import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadDefinition} from '../receipts/contract.js';
import {daybook} from '../release/service.js';
import {openWorkspace} from '../release/storage.js';
import {storeDayInputs,sweepStale} from '../release/refresh.js';
import {batch,day,following,last,local,sale,touch,traffic,
  crossDayCorrection,experimentBatches,experimentScopes,localCorrection} from '../scenarios/data.js';

const raw = JSON.parse(await readFile(new URL('../scenarios/shops.json',import.meta.url)));
const definition = loadDefinition(raw);
const first = '2026-12-03';

async function folder(t) {
  const path = await mkdtemp(join(tmpdir(),'daily-refresh-'));
  t.after(() => rm(path,{recursive:true,force:true}));
  return path;
}

async function dataset(app) {
  await app.ingestBundle(experimentBatches());
  const editions = new Map();
  for (const scope of experimentScopes) editions.set([scope.kind,scope.id,scope.day].join('/'),await app.publish(scope));
  return editions;
}

function keysOf(list) {
  return new Set(list.map(item => [item.scope.kind,item.scope.id,item.scope.day].join('/')));
}

test('局部客流更正只刷新确实受影响的范围，无关门店不重算、不出新版本',async t => {
  const app = daybook(await folder(t),definition);
  const editions = await dataset(app);
  await app.ingest(localCorrection());
  const result = await app.refresh(['fix-door']);
  assert.deepEqual(keysOf(result.published),new Set([
    'store/pine/'+day,'store/pine/'+following,'region/city/'+day,'region/city/'+following,
  ]));
  assert.ok(result.group && result.published.every(item => item.group===result.group && item.number===2));
  assert.equal(result.waiting.length,0);
  assert.deepEqual(new Set(result.untouched.map(scope => [scope.kind,scope.id,scope.day].join('/'))),
    new Set(['store/willow/'+day,'store/willow/'+following,'store/ridge/'+day,'region/county/'+day]));
  assert.ok(!result.computed.storeDays.some(row => row.store==='ridge'));
  assert.ok(!result.computed.partitions.some(key => key.startsWith('ridge/')));
  assert.equal((await app.read(editions.get('store/willow/'+day).id)).number,1);
  const causes = result.published.find(item => item.scope.day===following).causes.map(row => row.relation);
  assert.deepEqual(causes,['comparison']);
  const rerun = await app.refresh(['fix-door']);
  assert.equal(rerun.published.length,0);
  assert.equal(rerun.unchanged.length,2);
  assert.equal(rerun.untouched.length,6);
});

test('跨日补报回跳核销窗口内的旧日报，不牵连中间营业日',async t => {
  const app = daybook(await folder(t),definition);
  const editions = await dataset(app);
  for (const input of crossDayCorrection()) await app.ingest(input);
  const result = await app.refresh(['late-redeem','late-refund']);
  assert.deepEqual(keysOf(result.published),new Set(['store/pine/'+day,'region/city/'+day]));
  assert.ok(result.untouched.some(scope => scope.id==='pine' && scope.day===following));
  assert.ok(!result.computed.storeDays.some(row => row.store==='pine' && row.day===following));
  const pine = await app.read(result.published.find(item => item.scope.id==='pine').id);
  assert.equal(pine.report.campaigns[0].redeemed,2);
  assert.equal(pine.report.campaigns[0].sales,5600);
  assert.equal((await app.read(editions.get('store/pine/'+day).id)).report.campaigns[0].redeemed,1);
  const pending = result.unpublished.find(item => item.scope.id==='pine' && item.scope.day===last);
  assert.deepEqual(pending.reasons.missing,[{day:last,source:'traffic'}]);
});

test('原小票撤销使已发布日报进入等待并说明原因，恢复后同组重发',async t => {
  const app = daybook(await folder(t),definition);
  const editions = await dataset(app);
  await app.ingest(batch('void-p1','pine','pos',day,[{type:'void',id:'p1',at:local(day,'09:04:00'),revision:2}]));
  const blocked = await app.refresh(['void-p1']);
  assert.equal(blocked.published.length,0);
  assert.deepEqual(keysOf(blocked.waiting),new Set([
    'store/pine/'+day,'store/pine/'+following,'region/city/'+day,'region/city/'+following,
  ]));
  const pine = blocked.waiting.find(item => item.scope.id==='pine' && item.scope.day===day);
  assert.ok(pine.reasons.issues.some(issue => issue.code==='NO_SALE_FOR_REDEMPTION'));
  const tomorrow = blocked.waiting.find(item => item.scope.id==='pine' && item.scope.day===following);
  assert.ok(tomorrow.reasons.issues.some(issue => issue.code==='UNMATCHED_REFUND'));
  assert.ok(tomorrow.causes.some(row => row.relation==='refund-link'));
  assert.equal((await app.history({kind:'store',id:'pine',day})).latest,editions.get('store/pine/'+day).id);
  assert.equal((await app.read(editions.get('store/pine/'+day).id)).report.trade.gross,6500);
  await app.ingest(batch('restore-p1','pine','pos',day,[sale('p1',local(day,'09:04:00'),3600,{revision:3})]));
  const resolved = await app.refresh(['restore-p1']);
  assert.deepEqual(keysOf(resolved.published),keysOf(blocked.waiting));
  assert.ok(resolved.group && resolved.published.every(item => item.group===resolved.group && item.number===2));
});

test('全量逐日重算与增量刷新识别出过期的范围一致',async t => {
  const path = await folder(t);
  const app = daybook(path,definition);
  await dataset(app);
  for (const input of crossDayCorrection()) await app.ingest(input);
  const saved = await openWorkspace(path,definition).state();
  const stale = sweepStale(definition,saved,first,last);
  assert.deepEqual(keysOf(stale.stale),new Set(['store/pine/'+day,'region/city/'+day]));
  assert.ok(stale.computed.storeDays.length>10);
  const result = await app.refresh(['late-redeem','late-refund']);
  assert.ok(result.computed.storeDays.length<stale.computed.storeDays.length);
  const after = sweepStale(definition,await openWorkspace(path,definition).state(),first,last);
  assert.equal(after.stale.length,0);
});

test('无关门店的更正只影响自己的范围',async t => {
  const app = daybook(await folder(t),definition);
  const editions = await dataset(app);
  await app.ingest(batch('ridge-fix','ridge','traffic',day,[traffic('r4-a',local(day),50,8,{revision:2})]));
  const result = await app.refresh(['ridge-fix']);
  assert.deepEqual(keysOf(result.published),new Set(['store/ridge/'+day,'region/county/'+day]));
  assert.equal((await app.read(result.published.find(item => item.scope.id==='ridge').id)).report.footfall.entries,8);
  assert.equal((await app.read(editions.get('store/pine/'+day).id)).number,1);
  assert.equal((await app.history({kind:'region',id:'city',day})).latest,editions.get('region/city/'+day).id);
});

test('refresh-plan 只读识别，批次必须真实存在',async t => {
  const app = daybook(await folder(t),definition);
  await dataset(app);
  await app.ingest(localCorrection());
  const before = await app.history({kind:'store',id:'pine',day});
  const plan = await app.refreshPlan(['fix-door']);
  assert.equal(plan.applied,false);
  assert.equal(plan.refresh.length,4);
  assert.equal(plan.refresh[0].report,undefined);
  const after = await app.history({kind:'store',id:'pine',day});
  assert.deepEqual(after.editions,before.editions);
  await assert.rejects(app.refreshPlan(['missing-batch']),{code:'UNKNOWN_BATCH'});
  await assert.rejects(app.refresh([]),{code:'INPUT'});
});

test('同一小票的归因联动跨送达日时，次日报告凭结果比对纳入刷新',async t => {
  const spec = {
    stores:[{id:'pine',region:'city',cutover:180,zones:['front']}],
    campaigns:[{id:'c1',first:day,last:following,redeemHours:48}],
  };
  const def2 = loadDefinition(spec);
  const path = await folder(t);
  const app = daybook(path,def2);
  await app.ingestBundle([
    batch('t3','pine','traffic',first),batch('t4','pine','traffic',day),batch('t5','pine','traffic',following),
    batch('p4','pine','pos',day),batch('p5','pine','pos',following,[sale('s',local(following),700)]),
    batch('p6','pine','pos',last),batch('p7','pine','pos','2026-12-07'),
    batch('m4','pine','marketing',day,[
      touch('f-d',local(day),'delivered','fa',{campaign:'c1'}),
      touch('f-o',local(day,'09:01:00'),'opened','fa',{campaign:'c1'}),
      touch('f-c',local(day,'09:02:00'),'claimed','fa',{campaign:'c1'}),
    ]),
    batch('m5','pine','marketing',following,[
      touch('f-r',local(following,'09:30:00'),'redeemed','fa',{campaign:'c1',sale:'s'}),
    ]),
    batch('m6','pine','marketing',last),batch('m7','pine','marketing','2026-12-07'),
  ]);
  const day4 = await app.publish({kind:'store',id:'pine',day});
  const day5 = await app.publish({kind:'store',id:'pine',day:following});
  assert.equal(day4.report.campaigns[0].redeemed,1);
  assert.equal(day5.report.campaigns[0].delivered,0);
  await app.ingest(batch('drop-f','pine','marketing',day,[{type:'void',id:'f-d',at:local(day),revision:2}]));
  await app.ingest(batch('add-g','pine','marketing',following,[
    touch('g-d',local(following,'08:00:00'),'delivered','gb',{campaign:'c1'}),
    touch('g-o',local(following,'08:01:00'),'opened','gb',{campaign:'c1'}),
    touch('g-c',local(following,'08:02:00'),'claimed','gb',{campaign:'c1'}),
    touch('g-r',local(following,'09:30:00'),'redeemed','gb',{campaign:'c1',sale:'s'}),
  ]));
  const saved = await openWorkspace(path,def2).state();
  const inputs = storeDayInputs(def2,saved.registry,'pine',following);
  assert.ok(!inputs.some(cell => cell.day===day && cell.source==='marketing'));
  const result = await app.refresh(['drop-f','add-g']);
  assert.deepEqual(keysOf(result.published),new Set(['store/pine/'+day,'store/pine/'+following]));
  const tomorrow = result.published.find(item => item.scope.day===following);
  assert.ok(tomorrow.causes.some(row => row.relation==='contention'));
  const next = await app.read(tomorrow.id);
  assert.equal(next.report.campaigns[0].redeemed,1);
  assert.equal(next.report.campaigns[0].sales,700);
  const previous = await app.read(result.published.find(item => item.scope.day===day).id);
  assert.equal(previous.report.campaigns[0].redeemed,0);
});
