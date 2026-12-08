import {strict as assert} from 'node:assert';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadDefinition} from '../receipts/contract.js';
import {daybook} from '../release/service.js';
import {sweepStale} from '../release/refresh.js';
import {openWorkspace} from '../release/storage.js';
import {crossDayCorrection,day,experimentBatches,experimentScopes,following,last,localCorrection} from './data.js';

const definition = loadDefinition(JSON.parse(await readFile(new URL('./shops.json',import.meta.url))));
const first = '2026-12-03';

function keyOf(scope) {
  return [scope.kind,scope.id,scope.day].join('/');
}

function keysOf(list) {
  return new Set(list.map(item => keyOf(item.scope)));
}

async function sweep(root) {
  return sweepStale(definition,await openWorkspace(root,definition).state(),first,last);
}

async function baseline(root) {
  const app = daybook(root,definition);
  await app.ingestBundle(experimentBatches());
  const editions = new Map();
  for (const scope of experimentScopes) editions.set(keyOf(scope),await app.publish(scope));
  return {app,editions};
}

async function localRun(root) {
  const {app,editions} = await baseline(root);
  const fix = localCorrection();
  assert.equal((await app.ingest(fix)).corrected,1);
  const staleBefore = await sweep(root);
  const result = await app.refresh(['fix-door']);
  const expected = new Set(['store/pine/'+day,'store/pine/'+following,
    'region/city/'+day,'region/city/'+following]);
  assert.deepEqual(keysOf(result.published),expected);
  assert.deepEqual(keysOf(staleBefore.stale),expected);
  assert.equal(result.waiting.length,0);
  assert.equal(result.unpublished.length,0);
  assert.deepEqual(new Set(result.untouched.map(keyOf)),new Set([
    'store/willow/'+day,'store/willow/'+following,'store/ridge/'+day,'region/county/'+day,
  ]));
  assert.ok(result.group);
  assert.ok(result.published.every(item => item.group===result.group && item.number===2));
  for (const item of result.published) assert.equal(item.previous,editions.get(keyOf(item.scope)).id);
  const pine = await app.read(result.published.find(item => item.scope.id==='pine' && item.scope.day===day).id);
  assert.equal(pine.report.footfall.entries,31);
  const tomorrow = await app.read(result.published.find(item => item.scope.id==='pine' && item.scope.day===following).id);
  assert.equal(tomorrow.report.comparison.change.entries,-11);
  const city = await app.read(result.published.find(item => item.scope.kind==='region' && item.scope.day===day).id);
  assert.equal(city.report.footfall.entries,35);
  assert.equal((await app.read(editions.get('store/pine/'+day).id)).report.footfall.entries,33);
  const pinned = await app.series({kind:'store',id:'pine',day},following,{[day]:editions.get('store/pine/'+day).id});
  assert.equal(pinned.total.entries,53);
  assert.ok(!result.computed.storeDays.some(row => row.store==='ridge'));
  assert.deepEqual([...new Set(result.computed.storeDays.map(row => row.day))].sort(),[day,following]);
  assert.ok(!result.computed.partitions.some(key => key.startsWith('ridge/')));
  assert.equal((await sweep(root)).stale.length,0);
  const again = await app.refresh(['fix-door']);
  assert.equal(again.published.length,0);
  assert.equal(again.group,null);
  assert.equal(again.unchanged.length,2);
  assert.equal(again.untouched.length,6);
  assert.equal((await app.ingest(fix)).duplicate,true);
  assert.equal((await app.refresh(['fix-door'])).published.length,0);
  return {result,sweep:staleBefore};
}

async function crossDayRun(root) {
  const {app,editions} = await baseline(root);
  for (const input of crossDayCorrection()) await app.ingest(input);
  const staleBefore = await sweep(root);
  const result = await app.refresh(['late-redeem','late-refund']);
  const expected = new Set(['store/pine/'+day,'region/city/'+day]);
  assert.deepEqual(keysOf(result.published),expected);
  assert.deepEqual(keysOf(staleBefore.stale),expected);
  assert.equal(result.waiting.length,0);
  assert.ok(result.untouched.some(scope => keyOf(scope)==='store/pine/'+following));
  assert.ok(!result.computed.storeDays.some(row => row.store==='pine' && row.day===following));
  assert.ok(!result.computed.partitions.some(key => key.startsWith('ridge/')));
  const pending = result.unpublished.find(item => item.scope.id==='pine' && item.scope.day===last);
  assert.deepEqual(pending.reasons.missing,[{day:last,source:'traffic'}]);
  const pine = await app.read(result.published.find(item => item.scope.id==='pine').id);
  assert.equal(pine.report.campaigns[0].redeemed,2);
  assert.equal(pine.report.campaigns[0].sales,5600);
  const diff = await app.compare(editions.get('store/pine/'+day).id,pine.id);
  assert.deepEqual(diff.campaigns.find(item => item.identity==='winter').changes
    .filter(row => ['redeemed','sales'].includes(row.metric)),
    [{metric:'redeemed',before:1,after:2,delta:1},{metric:'sales',before:3600,after:5600,delta:2000}]);
  assert.equal((await app.read(editions.get('store/pine/'+day).id)).report.campaigns[0].redeemed,1);
  assert.equal((await sweep(root)).stale.length,0);
  return {result,sweep:staleBefore};
}

export async function correction() {
  const rootA = await mkdtemp(join(tmpdir(),'retail-local-fix-'));
  const rootB = await mkdtemp(join(tmpdir(),'retail-cross-day-'));
  try {
    const a = await localRun(rootA);
    const b = await crossDayRun(rootB);
    const count = list => list.length;
    console.log('对照样本：pine、willow（city 片区）与 ridge（county 片区），营业日 '+first+' 至 '+last+'，基线整组发布 8 版。');
    console.log('局部更正 fix-door（pine '+day+' 客流修订）：变化分区 '+count(a.result.partitions)+' 个，'+
      '刷新 '+count(a.result.published)+' 版同组可用（当日 + 次日对比），'+
      '实算门店日 '+count(a.result.computed.storeDays)+' 个、真实分区 '+count(a.result.computed.partitions)+' 个；'+
      '全量逐日重算需门店日 '+count(a.sweep.computed.storeDays)+' 个、分区 '+count(a.sweep.computed.partitions)+' 个，识别范围一致。');
    console.log('跨日更正 late-redeem + late-refund（事实落在 pine '+last+'）：变化分区 '+count(b.result.partitions)+' 个，'+
      '回跳刷新 '+count(b.result.published)+' 版（'+day+' 触达复盘），pine/'+following+' 未受牵连未重算，'+
      'pine/'+last+' 因客流未报齐等待；实算门店日 '+count(b.result.computed.storeDays)+' 个、'+
      '真实分区 '+count(b.result.computed.partitions)+' 个，全量对照一致。');
    console.log('两次刷新后旧版均按原编号可查，幂等重跑与无关门店不产生新版本。');
  } finally {
    await rm(rootA,{recursive:true,force:true});
    await rm(rootB,{recursive:true,force:true});
  }
}
