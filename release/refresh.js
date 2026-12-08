import {adjacent,fingerprint,label,requireThat} from '../receipts/contract.js';
import {eventKey} from '../receipts/decode.js';
import {active} from '../receipts/registry.js';
import {latestEligibleDay} from '../daybook/attribution.js';
import {regionView,storeView} from '../daybook/daily.js';
import {tradeLedger} from '../daybook/trade.js';

export const relations = Object.freeze({
  'same-day':'当日来源分区更新',
  'comparison':'次日客流对比使用本日基线',
  'refund-link':'本日小票被日后退款引用',
  'window':'落在活动核销窗口覆盖的营业日',
  'contention':'同一小票归因的送达先后联动',
  'region-member':'成员门店日报变化',
});

function scopeKey(scope) {
  return [scope.kind,scope.id,scope.day].join('/');
}

function cellKey(store,day,source) {
  return store+'/'+day+'/'+source;
}

function proofOf(definition,scope,report) {
  return fingerprint({scope,policy:definition.hash,report});
}

export function changedPartitions(registry,batchIds) {
  requireThat(Array.isArray(batchIds) && batchIds.length>0,'INPUT','请给出至少一个收件批次号');
  const found = new Map();
  for (const id of new Set(batchIds)) {
    const batch = label(id,'批次号');
    const receipt = registry.batches[batch];
    requireThat(receipt,'UNKNOWN_BATCH','没有该收件批次',{batch});
    const [store,source,day] = receipt.partition.split('/');
    const key = cellKey(store,day,source);
    const slot = found.get(key) ?? {store,source,day,key,batches:[]};
    slot.batches.push(batch);
    found.set(key,slot);
  }
  return [...found.values()].sort((a,b) => a.key.localeCompare(b.key));
}

function storeReach(definition,registry,part) {
  const reaches = new Map();
  const add = (day,relation) => {
    const list = reaches.get(day) ?? new Set();
    list.add(relation);
    reaches.set(day,list);
  };
  add(part.day,'same-day');
  if (part.source==='traffic') add(adjacent(part.day,1),'comparison');
  if (part.source==='pos') {
    for (const row of Object.values(registry.events)) {
      const event = row.event;
      if (event.store!==part.store || event.source!=='pos' ||
        event.type!=='refund' || event.day===part.day) continue;
      const original = registry.events[eventKey({store:part.store,source:'pos',id:event.sale})];
      if (original && original.event.day===part.day) add(event.day,'refund-link');
    }
  }
  if (part.source==='pos' || part.source==='marketing') {
    for (const campaign of definition.campaigns.values()) {
      const span = Math.ceil(campaign.redeemHours/24);
      const low = adjacent(part.day,-span);
      const high = part.source==='marketing' ? adjacent(part.day,span) : part.day;
      const start = low<campaign.first ? campaign.first : low;
      const end = high>campaign.last ? campaign.last : high;
      for (let day=start;day<=end;day=adjacent(day,1)) {
        add(day,day>part.day ? 'contention' : 'window');
      }
    }
  }
  return reaches;
}

export function storeDayInputs(definition,registry,storeId,day) {
  const rows = active(registry,storeId).map(item => item.event);
  const ledger = tradeLedger(rows);
  const cells = new Map();
  const put = (cellDay,source) => cells.set(cellDay+'/'+source,{day:cellDay,source});
  put(day,'pos');
  put(day,'traffic');
  put(day,'marketing');
  put(adjacent(day,-1),'traffic');
  for (const row of ledger.refunds.values()) {
    if (row.day!==day) continue;
    const origin = ledger.sales.get(row.sale).day;
    if (origin!==day) put(origin,'pos');
  }
  for (const campaign of definition.campaigns.values()) {
    if (day<campaign.first || day>campaign.last) continue;
    const through = latestEligibleDay(campaign,day);
    for (let cell=day;cell<=through;cell=adjacent(cell,1)) {
      put(cell,'pos');
      put(cell,'marketing');
    }
  }
  return [...cells.values()];
}

function recorder() {
  const storeDays = new Map();
  const regionDays = new Map();
  const partitions = new Set();
  const api = {
    store(store,day,report) {
      storeDays.set(store+'/'+day,{store,day});
      for (const cell of report.inputs) partitions.add(cellKey(store,cell.day,cell.source));
    },
    region(region,day,report) {
      regionDays.set(region+'/'+day,{region,day});
      for (const store of report.stores) api.store(store.store,day,store);
    },
    output() {
      return {
        storeDays:[...storeDays.values()].sort((a,b) => a.store.localeCompare(b.store) || a.day.localeCompare(b.day)),
        regionDays:[...regionDays.values()].sort((a,b) => a.region.localeCompare(b.region) || a.day.localeCompare(b.day)),
        partitions:[...partitions].sort(),
      };
    },
  };
  return api;
}

export function planRefresh(definition,saved,batchIds) {
  const partitions = changedPartitions(saved.registry,batchIds);
  const candidates = new Map();
  for (const part of partitions) {
    for (const [day,reached] of storeReach(definition,saved.registry,part)) {
      const key = part.store+'/'+day;
      const slot = candidates.get(key) ?? {store:part.store,day,relations:new Set(),partitions:new Set()};
      for (const relation of reached) slot.relations.add(relation);
      slot.partitions.add(part.key);
      candidates.set(key,slot);
    }
  }
  const computed = recorder();
  const stores = [];
  const affected = [];
  const ordered = [...candidates.values()]
    .sort((a,b) => a.store.localeCompare(b.store) || a.day.localeCompare(b.day));
  for (const candidate of ordered) {
    const report = storeView(definition,saved.registry,candidate.store,candidate.day);
    computed.store(candidate.store,candidate.day,report);
    const scope = {kind:'store',id:candidate.store,day:candidate.day};
    const causes = [...candidate.relations].sort()
      .map(relation => ({relation,explanation:relations[relation]}));
    const latest = saved.latest[scopeKey(scope)];
    if (!latest) {
      const hit = storeDayInputs(definition,saved.registry,candidate.store,candidate.day)
        .some(cell => candidate.partitions.has(cellKey(candidate.store,cell.day,cell.source)));
      if (hit) {
        stores.push({scope,disposition:'unpublished',status:report.status,reasons:report.reasons,causes});
        affected.push(candidate);
      }
      continue;
    }
    const edition = saved.editions[latest];
    if (proofOf(definition,scope,report)===edition.proof) {
      stores.push({scope,disposition:'unchanged',edition:latest,number:edition.number});
      continue;
    }
    const closed = report.status==='closed';
    stores.push({
      scope,disposition:closed ? 'refresh' : 'waiting',causes,
      edition:latest,number:edition.number,report,
      ...(closed ? {} : {status:report.status,reasons:report.reasons}),
    });
    affected.push(candidate);
  }
  const regionCandidates = new Map();
  for (const candidate of affected) {
    const region = definition.stores.get(candidate.store).region;
    const key = region+'/'+candidate.day;
    const slot = regionCandidates.get(key) ?? {region,day:candidate.day,members:new Set()};
    slot.members.add(candidate.store);
    regionCandidates.set(key,slot);
  }
  const regions = [];
  const regionOrder = [...regionCandidates.values()]
    .sort((a,b) => a.region.localeCompare(b.region) || a.day.localeCompare(b.day));
  for (const candidate of regionOrder) {
    const report = regionView(definition,saved.registry,candidate.region,candidate.day);
    computed.region(candidate.region,candidate.day,report);
    const scope = {kind:'region',id:candidate.region,day:candidate.day};
    const causes = [{relation:'region-member',explanation:relations['region-member'],
      members:[...candidate.members].sort()}];
    const latest = saved.latest[scopeKey(scope)];
    if (!latest) {
      regions.push({scope,disposition:'unpublished',status:report.status,causes});
      continue;
    }
    const edition = saved.editions[latest];
    if (proofOf(definition,scope,report)===edition.proof) {
      regions.push({scope,disposition:'unchanged',edition:latest,number:edition.number});
      continue;
    }
    const closed = report.status==='closed';
    regions.push({
      scope,disposition:closed ? 'refresh' : 'waiting',causes,
      edition:latest,number:edition.number,report,
      ...(closed ? {} : {status:report.status,reasons:{
        stores:report.stores.filter(store => store.status!=='closed')
          .map(store => ({store:store.store,...store.reasons})),
      }}),
    });
  }
  const items = [...stores,...regions];
  const planned = new Set(items.map(item => scopeKey(item.scope)));
  const untouched = Object.keys(saved.latest).filter(key => !planned.has(key)).map(key => {
    const [kind,id,day] = key.split('/');
    return {kind,id,day};
  }).sort((a,b) => a.day.localeCompare(b.day) || a.kind.localeCompare(b.kind) || a.id.localeCompare(b.id));
  const pick = disposition => items.filter(item => item.disposition===disposition);
  return {
    partitions,
    refresh:pick('refresh'),
    waiting:pick('waiting'),
    unchanged:pick('unchanged'),
    unpublished:pick('unpublished'),
    untouched,
    computed:computed.output(),
  };
}

function light(item) {
  const {report,...rest} = item;
  return rest;
}

export function presentPlan(plan,extra={}) {
  return {
    partitions:plan.partitions,
    refresh:plan.refresh.map(light),
    waiting:plan.waiting.map(light),
    unchanged:plan.unchanged.map(light),
    unpublished:plan.unpublished.map(light),
    untouched:plan.untouched,
    computed:plan.computed,
    ...extra,
  };
}

export function sweepStale(definition,saved,firstDay,lastDay) {
  const days = [];
  for (let day=firstDay;day<=lastDay;day=adjacent(day,1)) days.push(day);
  const computed = recorder();
  const stale = [];
  const check = (scope,report) => {
    const latest = saved.latest[scopeKey(scope)];
    if (!latest) return;
    if (proofOf(definition,scope,report)!==saved.editions[latest].proof) {
      stale.push({scope,edition:latest});
    }
  };
  for (const store of definition.stores.values()) {
    for (const day of days) {
      const report = storeView(definition,saved.registry,store.id,day);
      computed.store(store.id,day,report);
      check({kind:'store',id:store.id,day},report);
    }
  }
  const regions = [...new Set([...definition.stores.values()].map(store => store.region))].sort();
  for (const region of regions) {
    for (const day of days) {
      const report = regionView(definition,saved.registry,region,day);
      computed.region(region,day,report);
      check({kind:'region',id:region,day},report);
    }
  }
  return {stale,computed:computed.output()};
}
