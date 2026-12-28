"""Offline comparison view. Measurements and audio stay on the local machine."""

PAGE = r"""<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Voice lab · Studio benchmark</title>
<style>
:root{font:15px/1.5 "Segoe UI",sans-serif;background:#0b111a;color:#e7edf6;--mint:#69e3c4;--quiet:#a6b6cc;--border:#2a374b;--card:#131c29;color-scheme:dark}
*{box-sizing:border-box}body{max-width:1320px;margin:auto;padding:34px clamp(15px,4vw,64px) 70px}
h1,h2,p{margin:0}h1{font-size:clamp(30px,4vw,50px);line-height:1.14;letter-spacing:-.035em;margin:14px 0}
h2{font-size:22px;letter-spacing:-.015em;margin-top:30px;margin-bottom:4px}
h3{margin:0;font-size:17px}p,small{color:var(--quiet)}small{font-size:13px}
header,.row{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap}
.kicker{color:var(--mint);font-weight:650;letter-spacing:.15em;font-size:12px;text-transform:uppercase}
.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px;margin:15px 0}
article,.pane,details{background:var(--card);border:1px solid var(--border);border-radius:13px;padding:17px;min-width:0}
article b{font-size:22px}select,button{font:inherit;color:inherit;background:#1c293b;padding:8px 12px;border:1px solid #38485e;border-radius:7px;cursor:pointer;max-width:100%}
button:hover,button:focus-visible,select:focus-visible{border-color:var(--mint)}
select{width:100%;font-weight:600}audio{width:100%;display:block;height:39px;margin:10px 0}
article small{display:block;margin-top:7px;min-height:20px}
canvas{display:block;width:100%;height:auto;background:#060c18;border-radius:6px}
.stats{display:flex;gap:10px;flex-wrap:wrap;justify-content:space-between;padding:8px 0}
.stats span{color:var(--quiet);font-size:12px}.stats b{font:600 17px "Segoe UI";display:block;color:white}
img{display:block;width:100%;background:white;border-radius:7px}a{color:var(--mint);text-decoration:none}a:hover{text-decoration:underline}
summary{cursor:pointer;color:var(--mint);font-weight:600}details{margin-top:12px}details p{margin:8px 0}code{overflow-wrap:anywhere;font-size:12px}
.scroll{overflow-x:auto;margin-top:12px;border:1px solid var(--border);border-radius:11px}
table{font-variant-numeric:tabular-nums;border-collapse:collapse;width:100%;font-size:14px;background:var(--card)}
td,th{white-space:nowrap;padding:10px 12px;text-align:right;border-bottom:1px solid var(--border)}
th{font-weight:600;color:var(--quiet);font-size:12px;background:#1c293b}
tr:last-child td{border:0}td:first-child,th:first-child{text-align:left}tbody tr:hover{background:#1f2b3a}
td button{padding:3px 9px;margin-right:5px;font-size:12px}
.ok{color:var(--mint)}.warn{color:#ffc780}.muted{color:var(--quiet)}
.scale{display:inline-block;width:95px;height:9px;background:linear-gradient(to right,#081020,#293772,#056a98,#2fc2aa,#f5da6c,#fff9df);margin:0 5px}
.strip{display:grid;grid-template-columns:180px 1fr;gap:10px;align-items:center;margin:9px 0}.strip canvas{height:72px}.strip span{font-size: 13px}
.hint{border-left:3px solid var(--mint);padding-left:13px;margin-top:12px}
@media(max-width:760px){.grid{grid-template-columns:1fr}.strip{grid-template-columns:106px 1fr}.strip span{font-size:12px}td,th{padding:7px}article{padding:12px}}
</style>
<header><span class="kicker">Gen-Audio &nbsp; / &nbsp; FrameGen Studio</span><small id="meta"></small></header>
<h1>One line, nine voice paths</h1>
<p id="prompt"></p>
<p class="hint">One timed run per tool. Local services were already loaded. Other paths include process startup and model loading. Use the recordings to judge pronunciation and naturalness.</p>
<div class="row"><h2>Listen and compare</h2><small>Shared spectrogram scale &nbsp; −100 <i class="scale"></i> 0 dBFS</small></div>
<div class="grid" id="pair"></div>
<p>Each upper plot uses the same time and frequency axes. Click a BitCube to inspect the full projection. Native cubes span each file’s own duration and Nyquist frequency.</p>
<h2>Generation and playback</h2>
<p>Wall time includes the selected Studio operation. RTF is elapsed time divided by output duration. Lower is faster. LiveKit includes synthesis, room playback and two transcript checks.</p>
<div id="times" class="scroll"></div>
<h2>Frequency and timing</h2>
<p id="range"></p><div class="pane" id="strips" style="margin-top:12px"></div>
<div id="bands" class="scroll"></div>
<p class="hint">Read pitch cautiously across sample rates. With 1,024 samples, the native pitch layer can only detect down to about 141 Hz at 48 kHz, versus 71 Hz at 24 kHz. A higher reading after DeepFilterNet3 does not establish a change in voice pitch.</p>
<h2>Eight BitCube layers</h2>
<p>Revision 5 layer means. Brighter cells show higher values. These descriptors are heuristics. Confidence is not an ASR probability, and the composite is not a listener rating.</p>
<div id="layers" class="scroll"></div>
<h2>Recognition and analysis · first pass</h2>
<p class="hint" id="correction" hidden></p>
<p>All tools below received the same unmodified Kokoro WAV. Word error rate ignores case and punctuation. With six words, one error changes the score by 16.7 percentage points.</p>
<div id="asr" class="scroll"></div><div id="other" class="scroll"></div>
<section id="followup" hidden><h2>Copilot ONNX follow-up</h2>
<p>The first run above used the original adapter. The padding trial added 560 ms of pre-roll and flushed the final streaming window with silence. The corrected trial also changed encoder prompt 24 (Swedish) to 0 (US English) using the Nemotron prompt dictionary. Each recording was processed in a fresh worker.</p>
<div id="retry" class="scroll"></div></section>
<section id="runtime" hidden><h2>Worker telemetry</h2><p id="host"></p><div class="scroll" id="workers"></div><p class="hint" id="service"></p></section>
<details><summary>Shared voice profile and reproducibility</summary><div id="profile"></div></details>
<details><summary>Measurement notes</summary>
<p>Elapsed times are wall-clock measurements from the Studio process boundary. The tests ran in sequence on this Windows machine. File cache state was uncontrolled. A single short line cannot establish throughput, model quality or speaker identity.</p>
<p>The same profile specifies each engine’s native voice. VibeVoice 1.5B, 7B and PersonaPlex use the Carter WAV. Realtime and LiveKit use the corresponding streaming preset. Kokoro, Magpie and Qwen use their own voices. The voices and random seeds are not identical across architectures.</p>
<p>The shared spectra use mono 24 kHz analysis copies, a 1,024-sample Hann window and a 10 ms hop. Each vertical pixel shows the louder of two adjacent positive-frequency bins. The frequency range is approximately 0–10 kHz. Grey space is outside the recording. Files retain their original sample rate and level.</p>
<p>BW95 is the frequency below which 95% of spectral energy falls. High band is the fraction at or above 4 kHz. Pitch, centroid and onset rate are native layer medians. RMS and peak are in dBFS. Inverse HDR and the layer score should be interpreted alongside the audio.</p>
<p>All audio-producing paths were checked with the same local Nemotron 3.5 streaming 0.6B GGUF. DeepFilterNet3 processed clean synthetic speech. This tests signal preservation and does not establish noise rejection. Diarization was checked on one speaker only.</p>
</details>
<script>
const data=__RESULTS__;
const $=id=>document.getElementById(id), esc=s=>String(s).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const fmt=(x,n=2)=>Number.isFinite(x)?x.toFixed(n):'—';
const rows=data.rows, audioRows=rows.filter(r=>r.wav), speech=audioRows.filter(r=>r.action==='speak').sort((a,b)=>a.elapsed-b.elapsed);
const order=[...speech,...audioRows.filter(r=>r.action==='clean')], longest=Math.ceil(Math.max(...order.map(r=>r.result.seconds))*2)/2;
const name=r=>esc(r.label),short=r=>esc(r.label.split(' · ')[0]),rate=r=>'<span class="'+(r.wer?'warn':'ok')+'">'+fmt(100*r.wer,1)+'%</span>';
$('meta').textContent=data.started.slice(0,10)+'   /   '+rows.length+' measured paths   /   CPU';
$('prompt').textContent='“'+data.profile.text+'”  ·  '+data.profile.intent;
$('range').textContent='All plots run from 0 to '+longest+' seconds and 0 to 10 kHz. Each clip starts at the left edge. DeepFilterNet3 is compared with its clean input.';
function table(id,labels,body){
  const row=(cells,tag='td')=>'<tr>'+cells.map(v=>'<'+tag+'>'+v+'</'+tag+'>').join('')+'</tr>';
  $(id).innerHTML='<table><thead>'+row(labels,'th')+'</thead><tbody>'+body.map(c=>row(c)).join('')+'</tbody></table>'
}
function paint(el,r,axes=true){
  const raw=atob(r.bins), W=Math.round(longest*100), H=213;
  const buffer=document.createElement('canvas');buffer.width=W;buffer.height=H;
  const ctx=buffer.getContext('2d'), image=ctx.createImageData(W,H);
  const pal=[[8,16,32],[41,55,114],[5,106,152],[47,194,170],[245,218,108],[255,249,223]];
  for(let x=0;x<W;x++)for(let y=0;y<H;y++){
    let n=x*H+y,t=Math.min(4.9999,raw.charCodeAt(n)/20),i=Math.floor(t),p=((H-1-y)*W+x)*4;
    for(let c=0;c<3;c++)image.data[p+c]=n>=raw.length?[35,44,58][c]:pal[i][c]+(pal[i+1][c]-pal[i][c])*(t-i);
    image.data[p+3]=255;
  }
  ctx.putImageData(image,0,0);
  el.width=1000;el.height=axes?400:116;
  const g=el.getContext('2d');if(!axes){g.drawImage(buffer,0,0,1000,116);return}
  g.drawImage(buffer,84,24,877,320);g.font='22px Segoe UI';g.fillStyle='#b9c7d8';g.textAlign='right';
  [0,5,10].forEach(k=>g.fillText(k===10?'10kHz':k+'k',76,350-32*k));
  g.textAlign='center';for(let k=0;k<=4;k++)g.fillText(fmt(k*longest/4,2)+'s',84+877*k/4,380)
}
function listen(side,r){
 const target=$(side), options=order.map(v=>'<option value="'+v.id+'" '+(v===r?'selected':'')+'>'+name(v)+'</option>').join('');
 target.innerHTML='<div class="kicker">Track '+side+'</div><select aria-label="Track '+side+'">'+options+'</select><small>'+esc(r.voice)+'</small>'+
 '<audio controls preload="none" aria-label="'+name(r)+' audio" src="'+r.wav+'"></audio>'+
 '<canvas aria-label="Time and frequency plot"></canvas><div class="stats">'+
 [['Wall time',fmt(r.elapsed)+'s'],['Audio',fmt(r.result.seconds)+'s'],['Pitch',fmt(r.pitch,0)+' Hz'],['RMS',fmt(r.rms,1)+' dB']].map(([k,v])=>'<span>'+k+'<b>'+v+'</b></span>').join('')+'</div>'+
 '<button class="enlarge" style="padding:0;width:100%" aria-label="Enlarge BitCube"><img alt="Native eight-layer projection" src="'+r.cube+'"></button>'+
 '<small>Nemotron · '+esc(r.transcript)+' · '+rate(r)+' WER</small>'+
 '<div class="row"><button class="spectrum">Native spectrum</button><a download="'+r.id+'.wav" href="'+r.wav+'">Save WAV ↓</a></div>';
 target.querySelector('select').onchange=e=>listen(side,order.find(v=>v.id===e.target.value));
 target.querySelector('audio').onplay=e=>document.querySelectorAll('audio').forEach(a=>{if(e.target!==a)a.pause()});
 const zoom=key=>{const d=$('zoom');d.querySelector('img').src=r[key];d.querySelector('b').textContent=r.label;d.showModal()};
 target.querySelector('.enlarge').onclick=()=>zoom('cube');target.querySelector('.spectrum').onclick=()=>zoom('spectrogram');
 paint(target.querySelector('canvas'),r)
}
$('pair').innerHTML='<article id="A"></article><article id="B"></article>';
document.body.insertAdjacentHTML('beforeend','<dialog id="zoom" style="width:min(96vw,1200px);border:0;background:#131c29"><div class="row"><b></b><form method="dialog"><button>Close</button></form></div><img style="max-height:80vh;object-fit:contain;margin-top:10px" alt="Full size native plot"></dialog>');
listen('A',speech[0]);listen('B',speech.find(v=>v.id==='vibevoice-7b')||speech[1]||speech[0]);
table('times',['Engine','Compare','Wall s','Audio s','RTF','Native Hz','WER'],speech.map(r=>[name(r),'<button data-id="'+r.id+'">A</button><button data-id="'+r.id+'">B</button>',fmt(r.elapsed),fmt(r.result.seconds),fmt(r.rtf),r.result.sampleRate,rate(r)]));
$('times').onclick=e=>{const id=e.target.dataset.id;if(id){listen(e.target.textContent,speech.find(r=>r.id===id));$('pair').scrollIntoView({block:'start'})}};
for(const r of order){
 const d=document.createElement('div');d.className='strip';d.innerHTML='<span>'+short(r)+'<br><small>'+fmt(r.result.seconds)+' s</small></span><canvas aria-label="'+short(r)+' spectrum"></canvas>';
 $('strips').append(d);paint(d.querySelector('canvas'),r,false)
}
table('bands',['Output','Pitch Hz','Centroid Hz','Onsets/s','BW95 Hz','≥4 kHz','RMS dBFS','Peak dBFS','Full scale'],order.map(r=>[short(r),fmt(r.pitch,0),fmt(r.centroid,0),fmt(r.pace),fmt(r.bw95,0),fmt(r.high,2)+'%',fmt(r.rms,1),fmt(r.peak,1),fmt(100*r.full,3)+'%']));
const keys=Object.keys(order[0].means);
table('layers',['Output',...keys,'Composite','Inv HDR'],order.map(r=>[short(r),...keys.map(k=>'<span style="display:block;background:rgba(56,199,176,'+Math.min(.68,Math.max(0,r.means[k])*.85)+');padding:5px;border-radius:4px">'+fmt(r.means[k],3)+'</span>'),fmt(r.score,3),fmt(r.inv,3)]));
table('asr',['Recognizer','Wall s','Transcript','WER'],rows.filter(r=>r.action==='transcribe').sort((a,b)=>a.elapsed-b.elapsed).map(r=>[name(r),fmt(r.elapsed),esc(r.transcript||'No words returned'),rate(r)]));
if(data.retest){
 $('followup').hidden=false;
 if(data.english){
   const scores=Object.values(data.english);
   $('correction').hidden=false;
   $('correction').textContent='The original Copilot result below predates the language prompt correction. The corrected adapter matched '+scores.filter(s=>s.wer===0).length+' of '+scores.length+' recordings. See the follow-up table below.';
 }
 table('retry',['Source recording','Padding only','WER','US English + padding','WER','Corrected s'],speech.map(r=>{
   const v=data.retest[r.id],w=data.english?.[r.id];return [name(r),esc(v.result.transcript||'No words returned'),rate(v),w?esc(w.result.transcript||'No words returned'):'—',w?rate(w):'—',fmt(w?.seconds)]
 }));
}
function detail(r){
 const q=r.result;
 if(q.segments)return q.segments.map(s=>(s.speaker?'Speaker '+s.speaker:'Speech')+' · '+fmt(s.start)+'–'+fmt(s.end)+' s').join(', ')||'No speech detected';
 if(q.words)return q.words.map(w=>esc(w.word)+' '+fmt(w.start)).join(' · ');
 if(q.cosineSimilarity!=null)return 'First vs second half · cosine '+fmt(q.cosineSimilarity,3);
 if(q.receivedSamples)return 'Sent '+q.sentSamples+' samples · received '+q.receivedSamples+' including room padding · '+esc(q.transcript);
 return fmt(q.seconds)+' s · '+q.sampleRate+' Hz · '+rate(r)+' WER';
}
table('other',['Operation','Wall s','Observed result'],rows.filter(r=>!['transcribe','speak'].includes(r.action)).map(r=>[name(r),fmt(r.elapsed),detail(r)]));
const live=order.find(r=>r.id==='livekit');
if(data.telemetry){
 const {workers,host,dlm,personaProxy}=data.telemetry;
 $('runtime').hidden=false;
 $('host').textContent=host+' · Worker generation excludes loading. Peak memory is the process high-water mark. A dash indicates an unreported metric.';
 table('workers',['Engine','CPU threads','Generate s','First audio s','Peak GiB','Voice cache'],workers.map(w=>[esc(w.id),fmt(w.threads,0),fmt(w.seconds),fmt(w.first),fmt(w.peak/1073741824),w.voiceCacheHit==null?'—':w.voiceCacheHit?'Hit':'Miss']));
 $('service').textContent='DLM Speech completed '+dlm.completed+' warm requests, averaging '+fmt(dlm.meanFirstAudio,3)+' s to first audio. HTTP durations were '+dlm.httpSeconds.map(n=>fmt(n)).join(' and ')+' s. PersonaPlex returned HTTP '+personaProxy.status+' in '+fmt(personaProxy.elapsed)+' s. These service timings exclude the Studio client and monitor checks.';
}
$('profile').innerHTML='<p>Profile digest <code>'+esc(data.profileHash)+'</code></p><p>Native host digest <code>'+esc(data.hostHash)+'</code></p>'+
 (data.contractsHash?'<p>BitCube library digest <code>'+esc(data.contractsHash)+'</code></p>':'')+
 (live?'<p>LiveKit · '+detail(live)+'</p>':'')+'<pre style="white-space:pre-wrap;overflow-wrap:anywhere">'+esc(JSON.stringify(data.profile,null,2))+'</pre>';
</script></html>"""
