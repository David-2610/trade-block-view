'use strict';
// Offline benchmark. Uses an isolated, temporary Chromium profile and a synthetic NSE-sized snapshot.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { gzipSync } = require('node:zlib');
const { TradeBlockViewService } = require('../src/service/flow-service');
const { createDashboardServer } = require('../src/server/server');
const { getOrderBlockJsBundle } = require('../src/client/orderblock');
const wait = ms => new Promise(r => setTimeout(r, ms));
async function run() {
  const chrome = require('./capture-preview').findChrome();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ob-bench-'));
  const svc = new TradeBlockViewService({ dryRun: true, dbPath: path.join(tmp, 'db'), envPath: path.join(tmp, 'none') });
  svc.upstox.accessToken = '';
  svc.upstox.isConnected = () => false;
  const rows = svc.state.allRanked = Array.from({length:2627}, (_,i) => {
    const chgPct = ((i * 7531 % 1999) - 999) / 100;
    const volume = i * 2600, prev = 20 + i % 750, ltp = prev * (1 + chgPct/100);
    return { symbol:'SYM'+i, sector:'SEC'+(i%15), ltp, prev, chgPct, volume, turnover:volume*ltp, rupeeFlowCr:i%13 };
  });
  svc.state.stocksBySymbol = new Map(rows.map(s => [s.symbol,{...s}]));
  const batch = Object.fromEntries(rows.slice(0,2000).map(s=>[s.symbol,{ltp:s.ltp,volume:s.volume}]));
  const measure = async fn => {
    const timings = [];
    for (let i=0;i<7;i++) { const t=performance.now(); await fn(); timings.push(performance.now()-t); }
    return timings.sort((a,b)=>a-b)[3];
  };
  const mergeMs = await measure(()=>svc.mergeUpstoxTicks(batch));
  const filterMs = await measure(()=>svc.getOrderBlockFunnelSnapshot({sort:'VOLUME_DESC',filters:{volume:[500000,5000000],price:[50,500]}}));
  const snapshotMs = await measure(()=>svc.getOrderBlockFunnelSnapshot({sector:'SEC5',sort:'FLOW_SCORE'}));
  const {server}=createDashboardServer(svc);
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const browser=spawn(chrome,
    ['--headless','--no-first-run','--disable-background-networking','--remote-debugging-pipe','--user-data-dir='+path.join(tmp,'profile')],
    {stdio:['ignore','ignore','ignore','pipe','pipe'],windowsHide:true});
  let id=0, buffer='',sessionId;
  const pending = new Map();
  browser.stdio[4].setEncoding('utf8').on('data',chunk=>{
    const parts=(buffer+chunk).split('\0'); buffer=parts.pop();
    for(const part of parts) { const m=JSON.parse(part); pending.get(m.id)?.(m); pending.delete(m.id); }
  });
  function call(method, params={}) {
    return new Promise((resolve,reject)=>{
      pending.set(++id,m=>m.error?reject(Error(m.error.message)):resolve(m.result));
      browser.stdio[3].write(JSON.stringify({id,method,params,sessionId})+'\0');
    });
  }
  const evaluate=async expression=>{
    const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});
    if(r.exceptionDetails) throw Error(r.exceptionDetails.exception?.description);
    return r.result.value;
  };
  const timer=setTimeout(()=>browser.kill(),90000);
  try {
    const {targetId}=await call('Target.createTarget',{url:'about:blank'});
    sessionId=(await call('Target.attachToTarget',{targetId,flatten:true})).sessionId;
    await call('Page.enable'); await call('Performance.enable');
    await call('Emulation.setDeviceMetricsOverride',{width:1440,height:900,deviceScaleFactor:1.5,mobile:false});
    await call('Page.addScriptToEvaluateOnNewDocument',{source:`
      localStorage.setItem('ob_perf','${['eco','high'].includes(process.argv[2])?process.argv[2]:'balanced'}');
      window.block=0;window.err=[];window.onerror=m=>err.push(m);console.warn=(...a)=>err.push(a.join(' '));
      new PerformanceObserver(l=>l.getEntries().forEach(e=>block+=Math.max(0,e.duration-50))).observe({type:'longtask',buffered:true});
      const obs=new MutationObserver(()=>{if(document.querySelectorAll('.tile').length===56){window.readyAt=performance.now();obs.disconnect()}});
      obs.observe(document,{subtree:true,childList:true});`});
    await call('Page.navigate',{url:'http://127.0.0.1:'+server.address().port+'/app/orderblock'});
    for(let n=0;n<130 && !await evaluate('window.readyAt');n++) await wait(100);
    if(!await evaluate('window.readyAt')) throw Error(await evaluate(`JSON.stringify([location.href,window.err,document.body.innerText.slice(0,350),document.querySelectorAll('.tile').length])`));
    await wait(1100);
    if (process.argv.includes('--screenshots')) {
      for (const theme of ['dark', 'light']) {
        await evaluate(`document.querySelector('[data-theme-set="${theme}"]').click()`);
        if (theme === 'light') await evaluate("document.querySelector('#obFilters').click()");
        await wait(900);
        if (!await evaluate(`document.documentElement.dataset.theme === '${theme}' && document.querySelector('.rail-logo img').naturalWidth > 0`)) {
          throw Error('Theme or logo failed to load');
        }
        const {data} = await call('Page.captureScreenshot', {
          format:'jpeg', quality:91, clip:{x:0,y:0,width:1440,height:900,scale:2/3}
        });
        fs.writeFileSync(path.join(__dirname, '..', 'docs', 'preview-'+theme+'.jpg'), Buffer.from(data,'base64'));
      }
      return;
    }
    const metrics=async()=>Object.fromEntries((await call('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]));
    const idleStart=await metrics();
    await wait(1200);
    const before=await metrics();
    const idleBusyPct=100*(before.TaskDuration-idleStart.TaskDuration)/(before.Timestamp-idleStart.Timestamp);
    const stats=await evaluate(`(async()=>{
      const input=document.querySelector('#obFind input'), start=performance.now();
      input.focus(); document.body.offsetHeight;
      const searchMs=performance.now()-start, searchRows=document.querySelectorAll('.obf-r').length;
      input.blur();
      let frames=0, startFrame=performance.now();
      await new Promise(done=>{function frame(t){
        frames++; document.querySelectorAll('.tile')[frames%56].dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:710,clientY:230}));
        if(t-startFrame<2000)requestAnimationFrame(frame);else done();
      } requestAnimationFrame(frame)});
      const fps=frames*1000/(performance.now()-startFrame);
      const tile=document.querySelector('.tile'), d=structuredClone(OBF_FEED.data);
      const row=d.stocks.find(s=>!s.top); row.l+=.01; row.cp+=.01;
      const t=performance.now();OBF_FEED.onUpdate(d);document.body.offsetHeight;
      return {loadMs:performance.getEntriesByType('navigation')[0].loadEventEnd,readyAt,searchMs,searchRows,fps,
        updateMs:performance.now()-t,retained:tile.isConnected,react:!!document.querySelector('#__next')};
    })()`);
    await wait(250);
    const after=await metrics();
    await call('HeapProfiler.collectGarbage');
    const heap=(await metrics()).JSHeapUsedSize/1048576;
    const js=getOrderBlockJsBundle();
    const blockingMs = await evaluate('window.block');
    if (process.argv.includes('--check')) {
      const result=await evaluate(`(async()=>{
        const until=async fn=>{for(let i=0;i<200;i++){if(fn())return;await new Promise(r=>setTimeout(r,50))} throw Error('Timeout '+fn+' '+window.err)};
        const q=s=>document.querySelector(s);
        const original = q('.tile.c5'), ticket = q('.ticket'), changed=structuredClone(OBF_FEED.data);
        const stock=changed.stocks.find(s=>s.s===ticket.dataset.k);
        stock.l+=.5;stock.c+=.05;stock.cp+=.5;
        OBF_FEED.onUpdate(changed);
        if(!original.isConnected || ticket.isConnected || document.querySelectorAll('.tile').length!==56) throw Error('unexpected tile replacement '+window.err);
        q('#obFilters').click();
        await until(()=>q('#obRanges[open]'));
        let panel=q('#obRanges'), rows=panel.querySelectorAll('.ob-range');
        rows[0].querySelector('input').click();
        rows[0].querySelector('select').value='100000';
        rows[0].querySelector('[data-index="0"]').value=5;
        rows[0].querySelector('[data-index="1"]').value=50;
        rows[1].querySelector('input').click();
        rows[1].querySelector('[data-index="0"]').value=50;
        rows[1].querySelector('[data-index="1"]').value=500;
        panel.querySelector('button[type=submit]').click();
        await until(()=>OBF_FEED.data.stocks.length<2627);
        const matches=OBF_FEED.data.stocks.length;
        if(!matches || OBF_FEED.data.stocks.some(s=>+s.s.slice(3)*2600<500000 || +s.s.slice(3)*2600>5000000 || s.l<50 || s.l>500)) throw Error('filter mismatch');
        const sort=q('#obSortSel');sort.value='VOLUME_DESC';sort.dispatchEvent(new Event('change'));
        await until(()=>OBF_FEED.data.meta.filter.sort==='VOLUME_DESC');
        for(const g of ['bull','bear']) {
          const selected=OBF_FEED.data.stocks.filter(s=>s.top && s.g===g);
          if(selected.length!==28 || selected.some((s,i)=>i && s.metric>selected[i-1].metric)) throw Error('wrong sort');
        }
        q('#obFilters').click();
        panel=q('#obRanges');rows=panel.querySelectorAll('.ob-range');
        if (rows[0].querySelector('select').value!=='100000') throw Error('missing unit');
        rows[1].querySelector('[data-index="1"]').value=51;
        rows[1].querySelector('[data-index="0"]').value=50.99;
        panel.querySelector('button[type=submit]').click();
        await until(()=>q('#obEmptyState'));
        q('.ob-edit-filters').click();
        q('#obReset').click();
        await until(()=>document.querySelectorAll('.tile').length===56);
        return {matches,errors:window.err,restored:OBF_FEED.data.stocks.length};
      })()`);
      if(result.errors.length || result.restored!==2627) throw Error(JSON.stringify(result));
      await call('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:2,mobile:true});
      const mobile=await evaluate(`(async()=>{
        for(let i=0;i<100&&!document.querySelector('#stack .phbody .tile.c5');i++)await new Promise(r=>setTimeout(r,100));
        const tile=document.querySelector('#stack .phbody .tile.c5');
        document.querySelector('#obMobileFilters').click();
        await new Promise(r=>setTimeout(r,100));
        return {tiles:document.querySelectorAll('#stack .phbody .tile').length,
          ready:tile && getComputedStyle(tile).opacity!=='0' && !tile.closest('.phpre'),
          panel:!!document.querySelector('#obRanges[open]'), errors:window.err};
      })()`);
      if (!mobile.ready || !mobile.panel || mobile.errors.length) throw Error(JSON.stringify(mobile));
      console.log(result, mobile);
    }
    console.log(JSON.stringify({...stats,idleBusyPct,mergeMs,snapshotMs,filterMs,heapMB:heap,blockingMs,
      mainBusyPct:100*(after.TaskDuration-before.TaskDuration)/(after.Timestamp-before.Timestamp),
      layouts:after.LayoutCount-before.LayoutCount,bytes:Buffer.byteLength(js),gzip:gzipSync(js).length},null,2));
  } finally {
    clearTimeout(timer); browser.kill(); server.closeAllConnections(); server.close(); svc.store.close();
    await wait(400); fs.rmSync(tmp,{recursive:true,force:true,maxRetries:3});
  }
}
run().catch(err=>{console.error(err);process.exit(1)});
