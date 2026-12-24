const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, writeFile, readdir, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createDownloader, runTool } = require('../core/downloader.cjs');
test('processo senza shell: righe spezzate, uscita e argomenti letterali',async () => {
  const lines = [];
  const text = await runTool(process.execPath,['-e','process.stdout.write(process.argv[1]+"\\n"); process.stdout.write("fine")','a & b $(x)'],{onLine:line=>lines.push(line)});
  assert.equal(text,'a & b $(x)\nfine'); assert.deepEqual(lines,['a & b $(x)','fine']);
});
test('timeout e annullamento interrompono il processo',async () => {
  await assert.rejects(runTool(process.execPath,['-e','setInterval(()=>{},1000)'],{timeout:150}),/timeout/);
  const controller = new AbortController();
  const pending = runTool(process.execPath,['-e','setInterval(()=>{},1000)'],{signal:controller.signal});
  setTimeout(()=>controller.abort(),150); await assert.rejects(pending,/cancelled/);
});
test('integrazione downloader: progressi reali di protocollo e pulizia dopo il salvataggio',async () => {
  const tempRoot = await mkdtemp(join(tmpdir(),'flusiva-test-'));
  const updates = [];
  try {
    const downloader = createDownloader({toolsDir:'tools',tempRoot,runner:async (_exe,args,options)=>{
      assert.ok(args.includes('--ignore-config')); assert.equal(args.at(-1),'https://www.youtube.com/watch?v=BaW_jenozKc');
      assert.equal(options.env.ELECTRON_RUN_AS_NODE,'1');
      if (args.includes('--dump-single-json')) return JSON.stringify({id:'BaW_jenozKc',title:'Prova',duration:12,formats:[{ext:'mp4',height:720,vcodec:'avc1',acodec:'aac'}]});
      options.onLine('FLUSIVA: 42.5%'); options.onLine('[Merger] Merging formats');
      await writeFile(args[args.indexOf('-o')+1].replace('%(ext)s','mp4'),'fixture'); return '';
    }});
    const info = await downloader.inspect('https://youtu.be/BaW_jenozKc');
    const file = await downloader.download(info,'mp4','best',{onProgress:p=>updates.push(p)});
    assert.match(file.path,/media.mp4$/);assert.equal(updates[0].phase,'download');assert.equal(updates[0].percent,42.5);assert.deepEqual(updates[1],{phase:'conversion',percent:null});
    await file.cleanup();assert.deepEqual(await readdir(tempRoot),[]);
  } finally {await rm(tempRoot,{recursive:true,force:true});}
});
test('errore di conversione e annullamento non lasciano file temporanei',async () => {
  const tempRoot = await mkdtemp(join(tmpdir(),'flusiva-test-'));
  try {
    for (const raw of ['conversion failed','cancelled']) {
      const downloader=createDownloader({toolsDir:'tools',tempRoot,runner:async(_exe,args)=>{await writeFile(args[args.indexOf('-o')+1].replace('%(ext)s','part'),'partial');throw new Error(raw);}});
      await assert.rejects(downloader.download({url:'https://youtu.be/BaW_jenozKc',hasAudio:true},'mp3','320'));
      assert.deepEqual(await readdir(tempRoot),[]);
    }
  } finally {await rm(tempRoot,{recursive:true,force:true});}
});
test('il motore trasferisce tutte le piattaforme e SoundCloud accetta solo audio',async()=>{
  const tempRoot=await mkdtemp(join(tmpdir(),'flusiva-platform-engine-test-'));
  try {
    for(const [url,id,platform,format]of [
      ['https://www.tiktok.com/@creator/video/7123456789012345678','7123456789012345678','tiktok','mp4'],
      ['https://vimeo.com/1234567','1234567','vimeo','mp4'],
      ['https://www.instagram.com/reel/Chunk8-jurw/','Chunk8-jurw','instagram','mp4'],
      ['https://www.facebook.com/reel/274175099429670/','274175099429670','facebook','mp4'],
      ['https://dai.ly/x123abc','x123abc','dailymotion','mp4'],
      ['https://soundcloud.com/artist/track','123456','soundcloud','mp3']
    ]) {
      let transfers=0;
      const downloader=createDownloader({toolsDir:'tools',tempRoot,runner:async(_exe,args)=>{
        if(args.includes('-show_streams'))return JSON.stringify({format:{duration:'12'},streams:[{codec_type:'video'},{codec_type:'audio'}]});
        if(args.includes('--dump-single-json'))return JSON.stringify({id,duration:12,title:'Fixture',formats:[{ext:format==='mp3'?'m4a':'mp4',vcodec:format==='mp3'?'none':'avc1',acodec:'aac',height:format==='mp3'?undefined:720}]});
        transfers++;await writeFile(args[args.indexOf('-o')+1].replace('%(ext)s',format),'fixture');return '';
      }});
      const info=await downloader.inspect(url);assert.equal(info.platform,platform);
      if(platform==='soundcloud')await assert.rejects(downloader.download(info,'mp4','best'),/solo audio/);
      const result=await downloader.download(info,format,format==='mp3'?'192':'best');assert.equal(transfers,1);await result.cleanup();
    }
    assert.deepEqual(await readdir(tempRoot),[]);
  }finally{await rm(tempRoot,{recursive:true,force:true});}
});
test('un MP4 Meta senza video o troppo lungo viene rifiutato e ripulito',async()=>{
  const tempRoot=await mkdtemp(join(tmpdir(),'flusiva-meta-test-'));
  try{
    for(const facts of [{format:{duration:'12'},streams:[{codec_type:'audio'}]},{format:{duration:'21601'},streams:[{codec_type:'video'}]},{format:{},streams:[{codec_type:'video'}]}]){
      const downloader=createDownloader({toolsDir:'tools',tempRoot,runner:async(_exe,args)=>{
        if(args.includes('-show_streams'))return JSON.stringify(facts);
        await writeFile(args[args.indexOf('-o')+1].replace('%(ext)s','mp4'),'fixture');return '';
      }});
      await assert.rejects(downloader.download({url:'https://instagram.com/reel/Chunk8-jurw/',hasAudio:false,hasVideo:true},'mp4','best'));
      assert.deepEqual(await readdir(tempRoot),[]);
    }
  }finally{await rm(tempRoot,{recursive:true,force:true});}
});
test('un collegamento scaduto viene estratto di nuovo, gli altri errori no',async()=>{
  const tempRoot=await mkdtemp(join(tmpdir(),'flusiva-retry-test-'));
  try{
    for(const [message,failures,expected,ok]of [['ERROR: unable to download video data: HTTP Error 403: Forbidden',2,3,true],['ERROR: unable to download video data: HTTP Error 403: Forbidden',9,3,false],['ERROR: Sign in to confirm you’re not a bot',9,1,false]]){
      let calls=0;
      const downloader=createDownloader({toolsDir:'tools',tempRoot,runner:async(_exe,args,options)=>{
        calls++;if(process.platform==='linux')assert.ok(options.env.GCONV_PATH);
        const output=args[args.indexOf('-o')+1];
        if(calls<=failures){await writeFile(output.replace('%(ext)s','part'),'partial');throw new Error(message);}
        assert.deepEqual(await readdir(join(output,'..')),[]);
        await writeFile(output.replace('%(ext)s','mp3'),'fixture');return '';
      }});
      const pending=downloader.download({url:'https://youtu.be/BaW_jenozKc',hasAudio:true},'mp3','320');
      if(ok)await (await pending).cleanup();else await assert.rejects(pending);
      assert.equal(calls,expected);assert.deepEqual(await readdir(tempRoot),[]);
    }
  }finally{await rm(tempRoot,{recursive:true,force:true});}
});
