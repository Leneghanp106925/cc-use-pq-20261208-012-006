export const day = '2026-12-04';
export const following = '2026-12-05';
export const last = '2026-12-06';

export function traffic(id,at,passers,entries,options={}) {
  return {id,at,type:'bucket',zone:'front',passers,entries,revision:1,...options};
}
export function sale(id,at,amount,options={}) {
  return {id,at,type:'sale',amount,sku:'bread',channel:'card',revision:1,...options};
}
export function refund(id,at,amount,origin,options={}) {
  return {id,at,type:'refund',amount,sale:origin,revision:1,...options};
}
export function touch(id,at,type,contact='anon-1',options={}) {
  return {id,at,type,campaign:'winter',contact,revision:1,...options};
}
export function local(day, stamp='09:00:00') {
  return day+'T'+stamp+'+08:00';
}
export function batch(batch,store,source,day,events=[],seal=true) {
  return {batch,store,source,day,events,seal};
}

export function initialBatches() {
  return [
    batch('yesterday','pine','traffic','2026-12-03',[traffic('p-prev',local('2026-12-03'),140,45)]),
    batch('visits-p','pine','traffic',day,[traffic('p-first',local(day),100,30),
      traffic('p-side',local(day,'09:15:00'),20,3,{zone:'side'})]),
    batch('trade-p','pine','pos',day,[sale('p1',local(day,'09:04:00'),3600),
      sale('p2',local(day,'14:00:00'),2900,{sku:'oil',channel:'cash'})]),
    batch('marketing-p','pine','marketing',day,[
      touch('received',local(day),'delivered'),touch('open',local(day,'09:02:00'),'opened'),
      touch('claim',local(day,'09:03:00'),'claimed'),
      touch('redeem',local(day,'09:05:00'),'redeemed','anon-1',{sale:'p1'}),
    ]),
    batch('late-p1','pine','pos',following,[refund('refund-p',local(following),900,'p1')]),
    batch('late-m1','pine','marketing',following),
    batch('late-p2','pine','pos',last),
    batch('visits-w','willow','traffic',day,[traffic('w-first',local(day),40,4)]),
    batch('trades-w','willow','pos',day,[sale('w1',local(day,'09:26:00'),1600)]),
    batch('marketing-w','willow','marketing',day),
    batch('wp-late1','willow','pos',following),
    batch('wp-late2','willow','pos',last),
    batch('wm-late1','willow','marketing',following),
    batch('wm-late2','willow','marketing',last),
  ];
}

export function experimentBatches() {
  return [
    ...initialBatches(),
    batch('pine-mkt6','pine','marketing',last),
    batch('pine-traffic-5','pine','traffic',following,[traffic('p5-a',local(following),60,20)]),
    batch('pine-pos-5b','pine','pos',following,[sale('p3',local(following),2000)]),
    batch('anon2-funnel','pine','marketing',day,[
      touch('a2-d',local(following,'02:00:00'),'delivered','anon-2'),
      touch('a2-o',local(following,'02:01:00'),'opened','anon-2'),
      touch('a2-c',local(following,'02:02:00'),'claimed','anon-2'),
    ]),
    batch('willow-traffic-5','willow','traffic',following,[traffic('w5-a',local(following),30,6)]),
    batch('ridge-traffic-4','ridge','traffic',day,[traffic('r4-a',local(day),50,10)]),
    batch('ridge-pos-4','ridge','pos',day,[sale('r1',local(day,'10:00:00'),1200)]),
    batch('ridge-mkt-4','ridge','marketing',day),
    batch('ridge-pos-5','ridge','pos',following),
    batch('ridge-mkt-5','ridge','marketing',following),
    batch('ridge-pos-6','ridge','pos',last),
    batch('ridge-mkt-6','ridge','marketing',last),
  ];
}

export const experimentScopes = [
  {kind:'store',id:'pine',day},
  {kind:'store',id:'pine',day:following},
  {kind:'store',id:'willow',day},
  {kind:'store',id:'willow',day:following},
  {kind:'store',id:'ridge',day},
  {kind:'region',id:'city',day},
  {kind:'region',id:'city',day:following},
  {kind:'region',id:'county',day},
];

export function localCorrection() {
  return batch('fix-door','pine','traffic',day,[traffic('p-first',local(day),100,28,{revision:2})]);
}

export function crossDayCorrection() {
  return [
    batch('late-redeem','pine','marketing',last,[
      touch('a2-r',local(last,'03:30:00'),'redeemed','anon-2',{sale:'p3'}),
    ]),
    batch('late-refund','pine','pos',last,[refund('r-late',local(last,'11:00:00'),500,'p3')]),
  ];
}
