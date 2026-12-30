window.__ModuleLoader__.load({
  id: '@local/dsh-agent-plugin',
  factory(require) {
    const React = require('react');
    const { createElement: h, useState, useEffect } = React;
    const key = 'dsh-agent-monitor';
    const labels = { running: '工作中', waiting: '等待中', stopped: '已停止', failed: '异常', completed: '已完成', sleep: '休眠' };
    const supervisionLabels = { normal: '正常', check: '检查', warning: '警告', intervene: '介入', reschedule: '重排' };
    function Icon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round', strokeLinecap: 'round' },
        h('rect', { x: 2, y: 4, width: 20, height: 15, rx: 3 }), h('path', { d: 'M5 12h4l2-5 3 9 2-4h3M9 22h6' }));
    }
    const paths = {
      terminal: 'M4 4h16a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM6 9l3 3-3 3m6 0h5',
      cube: 'M12 2 3 7v10l9 5 9-5V7ZM3 7l9 5 9-5M12 12v10M7.5 4.5l9 5',
      close: 'M5 5l14 14M19 5 5 19',
      running: 'M3 12h4l3-8 4 16 3-8h4',
      waiting: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 7v5l3 2',
      completed: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M8 12l3 3 5-6',
      failed: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M12 7v6m0 3v.2',
      stopped: 'M12 3a9 9 0 1 0 0 18 9 9 0 1 0 0-18M9 9h6v6H9Z',
      sleep: 'M20.5 14.5a9 9 0 0 1-11-11 9 9 0 1 0 11 11Z',
      folder: 'M3 7V5a1 1 0 0 1 1-1h6l2 3h8a1 1 0 0 1 1 1v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Zm0 3h18',
      history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l4 2',
      refresh: 'M20 10a8 8 0 0 0-14-4L3 9m0-6v6h6m-5 5a8 8 0 0 0 14 4l3-3m0 6v-6h-6',
      arrow: 'M6 9l6 6 6-6',
      branch: 'M5 4v9a3 3 0 0 0 3 3h11m-5-5 5 5-5 5',
    };
    function glyph(type, size = 17, className) {
      return h('svg', { className, width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
        h('path', { d: paths[type] }));
    }
    const css = `
.dam{--bg:var(--dsw-alias-bg-base,#fff);--ink:var(--dsw-alias-label-primary,#142339);--muted:color-mix(in srgb,var(--ink) 64%,var(--bg));--line:color-mix(in srgb,var(--ink) 12%,var(--bg));--soft:color-mix(in srgb,var(--ink) 3%,var(--bg));--blue:#416ff3;--accent:var(--blue);height:100%;overflow:auto;background:var(--bg);color:var(--ink);font:14px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums;container-type:inline-size}
.dam *{box-sizing:border-box}
.dam [data-state=running]{--accent:#04ae83}
.dam [data-state=waiting]{--accent:#ef920b}
.dam [data-state=completed]{--accent:var(--blue)}
.dam [data-state=failed]{--accent:#f05264}
.dam [data-state=stopped]{--accent:#ed6c17}
.dam [data-state=sleep]{--accent:#9565df}
.dam [data-state],.dam .project,.dam .idle{--tone:color-mix(in srgb,var(--accent) 69%,var(--ink));--tint:color-mix(in srgb,var(--accent) 10%,var(--bg));--edge:color-mix(in srgb,var(--accent) 24%,var(--bg))}
.dam section{max-width:1180px;padding:28px 32px 36px;margin:auto}
.dam header,.dam .line,.dam .inline,.dam summary,.dam .idle,.dam .project-head,.dam .toast,.dam button{display:flex;align-items:center;gap:10px}
.dam .inline{gap:7px;min-width:0}
.dam header,.dam .line,.dam summary{justify-content:space-between}
.dam header{flex-wrap:wrap;margin-bottom:22px}
.dam strong{font-size:23px;font-weight:700;letter-spacing:-.4px}
.dam small,.dam .muted,.dam footer{font-size:13px;color:var(--muted)}
.dam svg{flex:none;display:block}
.dam .brand,.dam .symbol,.dam .folder{display:grid;place-items:center;flex:none;border-radius:10px}
.dam .brand{width:36px;height:36px;color:white;background:linear-gradient(135deg,#598bff,#414ee8);box-shadow:0 4px 12px #4060e72b}
.dam .brand svg{animation:dam-signal 3s ease-in-out infinite}
.dam .lamp{width:8px;height:8px;border-radius:50%;background:var(--accent);animation:dam-pulse 2.6s ease-out infinite}
.dam .lamp[data-state=failed]{animation:none}
.dam button{font:inherit;cursor:pointer;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:10px;padding:7px 13px;gap:6px;transition:background .2s,transform .2s,border-color .2s}
.dam button:hover{background:var(--soft);border-color:var(--blue);transform:translateY(-1px)}
.dam button:active{transform:scale(.95)}
.dam button:focus-visible,.dam summary:focus-visible{outline:2px solid var(--blue);outline-offset:-3px}
.dam .spin{animation:dam-spin .62s ease}
.dam .stats{display:grid;gap:12px;grid-template-columns:repeat(4,minmax(0,1fr));margin-bottom:20px}
.dam .box{isolation:isolate;position:relative;overflow:hidden;border:1px solid var(--edge);border-radius:16px;padding:15px 18px;background:linear-gradient(120deg,color-mix(in srgb,var(--accent) 5%,var(--bg)),var(--tint));animation:dam-in .4s ease backwards;transition:transform .22s,box-shadow .22s}
.dam .box:after{content:"";position:absolute;z-index:-1;right:-42px;bottom:-53px;box-sizing:border-box;width:120px;height:120px;border-radius:50%;corner-shape:round;border:14px solid var(--accent);opacity:.095;box-shadow:0 0 0 9px var(--bg),0 0 0 11px var(--accent);transition:transform .45s}
.dam .box:hover{transform:translateY(-3px);box-shadow:0 6px 16px color-mix(in srgb,var(--accent) 13%,transparent)}
.dam .box:hover:after{transform:scale(1.2)}
.dam .box .inline{font-weight:650;color:var(--tone);gap:9px}
.dam .symbol{color:white;background:var(--accent);width:28px;height:28px;border-radius:9px}
.dam .count{font-size:34px;font-weight:700;line-height:1.15;margin-top:9px;letter-spacing:-1px;animation:dam-number .42s cubic-bezier(.2,.8,.3,1.25)}
.dam .idle{isolation:isolate;position:relative;overflow:hidden;gap:14px;padding:19px 22px;background:linear-gradient(100deg,var(--soft),color-mix(in srgb,var(--blue) 7%,var(--bg)));border:1px solid var(--line);border-radius:16px;margin-bottom:24px;animation:dam-in .45s ease}
.dam .idle b{font-size:16px;display:block;margin-bottom:3px}
.dam .idle:before{content:"";position:absolute;inset:0 0 0 45%;z-index:-1;background:radial-gradient(var(--blue) 1px,transparent 1px) 0 0/11px 11px;opacity:.18;mask-image:linear-gradient(90deg,transparent,#000)}
.dam .radar{position:absolute;z-index:-1;right:9%;width:128px;height:128px;border-radius:50%;background:repeating-radial-gradient(circle,transparent 0 19px,#547cfa45 20px 21px);display:grid;place-items:center}
.dam .radar:before,.dam .radar:after{content:"";position:absolute;border-radius:50%}
.dam .radar:before{inset:2px;background:conic-gradient(transparent 275deg,#467afa5e 359deg,#4879ff 360deg);animation:dam-spin 6s linear infinite}
.dam .radar:after{width:8px;height:8px;background:var(--blue);box-shadow:27px -26px 0 -1px #44b0f6,-36px 14px 0 -1px #8e71ee;animation:dam-beacon 3s ease-in-out infinite}
.dam details{min-width:0}
.dam summary{cursor:pointer;list-style:none;transition:background .18s}
.dam summary::-webkit-details-marker{display:none}
.dam .arrow{color:var(--muted);transition:transform .28s ease}
.dam details[open]>summary .arrow{transform:rotate(180deg)}
.dam details[open]>.body{animation:dam-in .28s ease}
@supports (interpolate-size:allow-keywords){
 .dam details{interpolate-size:allow-keywords}
 .dam details::details-content{block-size:0;overflow:clip;transition:block-size .28s ease,content-visibility .28s allow-discrete}
 .dam details[open]::details-content{block-size:auto}
}
.dam .history>summary{font-size:16px;font-weight:650;padding:6px 0 12px}
.dam .history>summary:hover{color:var(--blue)}
.dam .badge{font:600 12px/21px system-ui;min-width:24px;text-align:center;border-radius:7px;padding:0 7px;background:var(--soft)}
.dam .project{min-width:0;border:1px solid var(--line);border-radius:16px;margin-bottom:16px;padding:18px;background:var(--bg);box-shadow:0 3px 12px #142c5007;animation:dam-in .35s ease backwards}
.dam .project-head{margin-bottom:15px;gap:12px}
.dam .folder{background:var(--tint);color:var(--blue);width:40px;height:40px;border-radius:12px}
.dam h3{font-size:16px;font-weight:680;margin:0;overflow-wrap:anywhere}
.dam .path{overflow-wrap:anywhere;user-select:text;font-size:13px}
.dam .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,274px),1fr));gap:12px;margin-bottom:16px;align-items:start}
.dam article{min-width:0;overflow-wrap:anywhere;position:relative;padding:16px;border-radius:13px;border:1px solid var(--edge);border-top:3px solid var(--accent);background:linear-gradient(165deg,var(--tint),var(--bg) 55%);animation:dam-in .42s ease backwards;transition:transform .22s,box-shadow .22s}
.dam article:hover{transform:translateY(-2px);box-shadow:0 5px 16px #1d335116}
.dam article>.line:first-child{min-height:44px}
.dam article .name{min-width:0}
.dam .one-line{display:block;min-width:0;max-width:100%;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dam .model-name{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere}
.dam .tag{font-size:12px;font-weight:650;border-radius:8px;padding:4px 8px;white-space:nowrap;color:var(--tone);background:var(--tint);flex:none;animation:dam-in .3s ease}
.dam .bars{display:flex;align-items:center;height:14px;gap:2px}
.dam .bars i{width:3px;background:var(--tone);height:11px;border-radius:3px;animation:dam-bars .95s ease-in-out infinite alternate}
.dam .bars i:nth-child(2){animation-delay:-.65s;height:14px}
.dam .bars i:nth-child(3){animation-delay:-.3s}
.dam article[data-state=waiting] .tag svg{animation:dam-wait 2.6s ease-in-out infinite}
.dam .model{margin:16px 0;font-size:13px}
.dam .branch{font-size:12px;color:var(--muted);margin-bottom:4px}
.dam .branch svg{color:#9265df}
.dam .track{height:6px;border-radius:6px;background:var(--line);margin-top:9px;overflow:hidden}
.dam .track div{height:100%;border-radius:inherit;transition:width .65s ease;background:var(--accent);transform-origin:left;animation:dam-fill .7s ease}
.dam .bucket{margin-top:9px;border-radius:11px;border:1px solid var(--edge);overflow:hidden}
.dam .bucket>summary{font-weight:650;color:var(--tone);background:color-mix(in srgb,var(--accent) 6%,var(--bg));padding:12px 14px}
.dam .bucket>summary:hover{background:var(--tint)}
.dam .bucket .badge{background:var(--tint);color:var(--tone)}
.dam .bucket .arrow{color:var(--tone)}
.dam .task{border-top:1px solid var(--line);overflow-wrap:anywhere}
.dam .task>summary{font-weight:400}
.dam .task>summary:hover,.dam .task[open]>summary{background:var(--soft)}
.dam .entry{display:grid;grid-template-columns:1.4fr 1.2fr 84px 40px auto;padding:13px 14px;gap:13px}
.dam .entry>*{min-width:0}
.dam .entry .name{border-left:3px solid var(--accent);padding-left:10px}
.dam .entry .model{margin:0}
.dam .more{font-size:12px;white-space:nowrap;color:var(--muted);gap:4px}
.dam .task[open] .more,.dam .task[open] .more svg{color:var(--blue)}
.dam .task .path{padding:4px 16px 14px;background:var(--soft)}
.dam .task .path small{display:block;margin-bottom:4px}
.dam article .task{margin-top:14px}
.dam article .task>summary{padding:10px 0 0;font-size:13px;color:var(--muted)}
.dam article .task>summary:hover,.dam article .task[open]>summary,.dam article .task .path{background:transparent}
.dam article .task .path{padding:0;margin:8px 0 0}
.dam .notice{border-left:3px solid #da9216;padding:8px 14px;margin-bottom:14px;background:#da921611}
.dam .toast{padding:13px 16px;background:var(--tint);border:1px solid var(--edge);box-shadow:0 6px 24px #162e4e12;border-radius:12px;margin-bottom:16px;animation:dam-in .34s ease,dam-out .32s 6.15s ease forwards;overflow-wrap:anywhere}
.dam .toast svg{color:var(--tone)}
.dam .supervision{display:flex;flex-wrap:wrap;align-items:center;gap:4px 9px;min-width:0;max-width:100%;font-size:12px;line-height:1.55;color:var(--muted);overflow-wrap:anywhere;word-break:break-word}
.dam .supervision>*{min-width:0;max-width:100%}
.dam .supervision[data-level=normal]{--sv:#2a9d78}
.dam .supervision[data-level=check]{--sv:#c28a12}
.dam .supervision[data-level=warning]{--sv:#d97706}
.dam .supervision[data-level=intervene]{--sv:#e04b64}
.dam .supervision[data-level=reschedule]{--sv:#8b5cf6}
.dam .supervision .sv-level b{font-weight:680;color:color-mix(in srgb,var(--sv) 78%,var(--ink))}
.dam .supervision .sv-progress{color:var(--muted);font-variant-numeric:tabular-nums}
.dam .supervision .sv-reason{flex:1 1 100%;color:var(--ink);overflow-wrap:anywhere;word-break:break-word}
.dam .supervision .sv-corrections{color:var(--muted);font-variant-numeric:tabular-nums}
.dam article>.supervision{margin-top:8px;padding:6px 9px;border-radius:9px;border:1px solid var(--line);border-left:3px solid var(--sv);background:var(--soft)}
.dam .node .supervision{margin-top:0;padding:5px 7px;border-radius:8px;border:1px solid color-mix(in srgb,var(--sv) 22%,var(--bg));border-left:3px solid var(--sv);background:color-mix(in srgb,var(--sv) 6%,var(--bg))}
.dam footer{margin-top:18px;line-height:1.8}
@keyframes dam-in{from{opacity:0;transform:translateY(7px)}to{opacity:1;transform:none}}
@keyframes dam-out{to{opacity:0;transform:translateY(-5px)}}
@keyframes dam-number{from{opacity:0;transform:translateY(7px) scale(.9);transform-origin:left}}
@keyframes dam-spin{to{transform:rotate(360deg)}}
@keyframes dam-pulse{0%{box-shadow:0 0 0 0 var(--accent)}75%,100%{box-shadow:0 0 0 6px transparent}}
@keyframes dam-bars{from{transform:scaleY(.32)}to{transform:scaleY(1)}}
@keyframes dam-signal{0%,60%,100%{transform:scaleY(1)}70%{transform:scaleY(.65)}80%{transform:scaleY(1.2)}}
@keyframes dam-wait{0%,70%,100%{transform:rotate(0)}80%{transform:rotate(18deg)}90%{transform:rotate(-12deg)}}
@keyframes dam-fill{from{transform:scaleX(0)}}
@keyframes dam-beacon{50%{opacity:.45}}
@container(max-width:730px){
 .dam section{padding:20px}
 .dam .stats{gap:9px}
 .dam .box{padding:12px}
 .dam .entry{grid-template-columns:1.1fr 1fr auto;gap:8px}
 .dam .entry .more{grid-column:3;grid-row:1 / 3}
}
@container(max-width:570px){
 .dam section{padding:16px}
 .dam .stats{grid-template-columns:1fr 1fr}
 .dam .count{font-size:28px}
 .dam .project{padding:12px}
 .dam .idle{padding:14px}
 .dam .radar{right:-18px;opacity:.6}
 .dam .folder{width:32px;height:32px}
 .dam .entry{grid-template-columns:1fr auto}
 .dam .entry .model{grid-column:1 / -1}
 .dam .entry .more{grid-column:2;grid-row:1}
}
.dam .views{display:flex;gap:3px;padding:3px;background:var(--soft);border:1px solid var(--line);border-radius:11px}
.dam .views button{font-size:13px;padding:4px 10px;border:0;background:transparent;color:var(--muted);border-radius:8px}
.dam .views button[aria-pressed=true]{color:var(--blue);background:var(--bg);box-shadow:0 2px 6px #17397219;font-weight:650}
.dam header>.line{flex-wrap:wrap}
.dam .routing{container-type:inline-size}
.dam .project-filter{display:flex;align-items:center;gap:10px;margin-bottom:16px;font-size:14px;font-weight:600}
.dam .project-filter select{min-width:0;max-width:100%;width:340px;color:var(--ink);background:var(--bg);font:inherit;font-size:13px;padding:7px 9px;border:1px solid var(--line);border-radius:9px}
.dam .route{border-radius:15px;overflow:hidden;border:1px solid var(--line);margin-bottom:14px}
.dam .route:last-child{margin-bottom:0}
.dam .route-head,.dam .route-log,.dam .pool{padding:12px 16px}
.dam .route-head{flex-wrap:wrap;gap:6px;font-size:13px}
.dam .route-head b{overflow-wrap:anywhere}
.dam .capacity{display:flex;align-items:center;gap:5px;font-size:12px;color:var(--muted);white-space:nowrap}
.dam .capacity b{color:var(--ink);font-size:14px;margin:0 4px}
.dam .capacity i{display:block;width:19px;height:6px;border-radius:6px;background:var(--line);transition:background .35s}
.dam .capacity .on{background:var(--blue)}
.dam .capacity .wait{background:#ee9a13}
.dam .route-map{position:relative;isolation:isolate;padding:18px 16px 20px;border-block:1px solid var(--line);background:radial-gradient(ellipse at 50% 32%,#5c83fd18,transparent 57%),radial-gradient(circle,color-mix(in srgb,var(--blue) 17%,transparent) .85px,transparent 1px) center/16px 16px,color-mix(in srgb,var(--blue) 2%,var(--bg))}
.dam .wire-layer{position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:-1;overflow:visible}
.dam .packet{offset-distance:0%;animation:dam-flow 2.5s linear infinite}
.dam .packet.back{animation:dam-back 1.6s ease-in-out forwards}
.dam .legend{position:absolute;top:25px;right:16px;color:var(--muted);font-size:11px;gap:5px}
.dam .legend i{width:17px;border-top:2px solid var(--blue)}
.dam .legend i:last-of-type{border-top:2px dashed #02ae86;margin-left:5px}
 .dam .hub{display:flex;align-items:center;position:relative;isolation:isolate;overflow:hidden;justify-content:space-between;gap:12px;margin:8px auto 0;width:min(294px,98%);padding:13px 16px;border:0;border-radius:16px;color:white;background:linear-gradient(120deg,#2453db,#4669f0 60%,#6055e9);box-shadow:0 7px 18px #315fe333}
.dam .hub:before{content:"";position:absolute;z-index:-1;inset:0;background:repeating-radial-gradient(circle at calc(100% - 42px) 64%,transparent 0 13px,#ffffff13 13.5px 14.5px);mask-image:linear-gradient(90deg,transparent 42%,black)}
.dam .hub b{font-size:16px}
.dam .hub .bars i{background:#fff}
.dam .hub small{display:block;font-size:12px;color:#f2f6ff;margin-top:2px}
.dam .av{width:34px;height:34px;display:grid;place-items:center;flex:none;color:var(--wire);background:var(--wash);border-radius:10px}
.dam .hub .av{background:#ffffff24;border:1px solid #ffffff38;color:white}
.dam .route-slots{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));margin-top:74px;gap:12px;align-items:stretch}
.dam .bay:first-child .node{background:linear-gradient(130deg,var(--wash),var(--bg));border-color:color-mix(in srgb,var(--wire) 45%,var(--bg))}
.dam .bay:nth-child(4){--wire:#dc6a35}
.dam .bay{--wire:#3878ef;--wash:color-mix(in srgb,var(--wire) 10%,var(--bg));position:relative;min-width:0}
.dam .bay:nth-child(2){--wire:#009e94}
.dam .bay:nth-child(3){--wire:#9159eb}
.dam .bay[data-phase=waiting]{--wire:#ed9418}
.dam .bay[data-phase=return]{--wire:#06af82}
.dam .bay[data-phase=empty]{--wire:var(--muted)}
.dam .port{position:absolute;z-index:1;top:-5px;left:calc(50% - 5px);width:10px;height:10px;background:var(--bg);border:2px solid var(--wire);border-radius:50%;pointer-events:none}
.dam .node{display:flex;flex-direction:column;justify-content:space-between;align-items:stretch;gap:12px;width:100%;height:100%;min-height:132px;padding:14px;text-align:left;overflow-wrap:anywhere;background:linear-gradient(145deg,var(--wash),var(--bg) 58%);border:1px solid color-mix(in srgb,var(--wire) 35%,var(--bg));border-radius:14px;box-shadow:0 4px 13px #172e5709}
.dam .node:hover{border-color:var(--wire);box-shadow:0 6px 17px var(--wash);background:var(--bg)}
.dam .node .tag{padding:3px 6px;font-size:12px;gap:5px}
.dam .node .line{flex-wrap:wrap;gap:6px}
.dam .node .inline{min-width:0;max-width:100%}
.dam .node .model-name,.dam .node .muted{font-size:12px;overflow-wrap:anywhere}
.dam .node .track{margin-top:6px}
.dam .vacant{justify-content:center;align-items:center;gap:4px;color:var(--muted);border:1px dashed var(--line);box-shadow:none;background:color-mix(in srgb,var(--bg) 67%,transparent);text-align:center}
.dam .vacant small{font-size:12px}
.dam .bay[data-phase=wake] .node,.dam .bay[data-phase=start] .node{animation:dam-arrive 1.6s ease}
.dam .route-log{font-size:13px;overflow-wrap:anywhere;animation:dam-in .3s ease}
.dam .route-log svg{color:var(--blue)}
.dam .route-log time{font-size:12px;color:var(--muted)}
.dam .route-log time,.dam .route-log svg{flex:none}
.dam .route-events{max-height:200px;overflow:auto;background:var(--soft)}
.dam .route-events .route-log{padding-block:8px;border-top:1px solid var(--line)}
.dam .pool-head{flex-wrap:wrap;gap:4px}
.dam .pool-head small{font-size:12px}
.dam .pool{border-top:1px solid var(--line)}
.dam .pool-head>.inline{color:var(--tone);font-weight:600}
.dam .sleepers{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,184px),1fr));gap:9px;margin-top:10px}
.dam .sleepers button{display:block;text-align:left;justify-content:space-between;min-width:0;overflow-wrap:anywhere;padding:10px;background:var(--soft);font-size:13px}
.dam .sleepers .line{gap:6px}
.dam .sleepers .line span{margin-right:auto}
.dam .sleepers .usage{display:grid;grid-template-columns:minmax(0,1fr) 32px 66px;text-align:right;align-items:center;gap:9px;margin-top:9px;font-size:12px;color:var(--muted);font-weight:550;line-height:18px}
.dam .sleepers .usage b{white-space:nowrap;text-align:center;color:var(--tone);border-left:1px solid var(--line);padding-left:9px;font-weight:600}
.dam .sleepers .track{height:5px;margin:0}
.dam .sleepers button:hover{background:var(--tint)}
.dam .sleepers button svg:first-child{color:var(--tone)}
.dam .sleepers button svg:last-child{transform:rotate(-90deg)}
.dam .sleepers button[data-state=stopped]{border-color:var(--edge);background:color-mix(in srgb,var(--accent) 5%,var(--bg))}
.dam .sleepers .tag{display:inline-flex;vertical-align:middle;margin-top:7px;padding:2px 6px}
.dam dialog{width:min(420px,92vw);color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:20px;box-shadow:0 25px 65px #0f204340;padding:22px;overflow-wrap:anywhere}
.dam dialog[open]{animation:dam-in .26s ease}
.dam dialog::backdrop{background:#111c3859;backdrop-filter:blur(4px)}
.dam dialog dl{display:grid;grid-template-columns:80px 1fr;gap:11px;padding:15px 0;border-block:1px solid var(--line);font-size:13px}
.dam dialog dt{color:var(--muted)}
.dam dialog dd{margin:0;min-width:0;user-select:text}
.dam dialog b{font-size:18px;min-width:0}
@keyframes dam-flow{to{offset-distance:100%}}
@keyframes dam-back{from{offset-distance:100%}90%{opacity:1}to{offset-distance:0%;opacity:0}}
@keyframes dam-arrive{0%{transform:translateY(12px) scale(.94);opacity:.45}40%{box-shadow:0 0 0 5px var(--wash)}100%{transform:none}}
@container(max-width:780px){
 .dam .route-map{padding-inline:10px}
 .dam .route-slots{gap:9px}
 .dam .node{padding:12px 10px}
 .dam .node .av{display:none}
 .dam .node>.line:first-child{flex-direction:column;align-items:flex-start}
 .dam .node .tag{font-size:11px}
}
@container(max-width:620px){
 .dam .route-slots{grid-template-columns:1fr;gap:12px;margin:32px 0 0 30px}
 .dam .port{top:calc(50% - 5px);left:-5px}
 .dam .node{min-height:0;padding:10px 13px;gap:6px}
 .dam .node .av{display:grid;width:28px;height:28px}
 .dam .node>.line:first-child{flex-direction:row;align-items:center}
 .dam .vacant{min-height:62px;flex-direction:row;flex-wrap:wrap}
 .dam .legend{display:none}
 .dam .hub{padding:12px;gap:6px}
 .dam .hub .av{display:none}
 .dam .route-log{flex-wrap:wrap}
}
@media(prefers-reduced-motion:reduce){.dam .packet{display:none}}
@media(prefers-reduced-motion:reduce){.dam *,.dam *:before,.dam *:after{animation:none!important;transition:none!important;transform:none!important}.dam details::details-content{transition:none!important}.dam details[open]>summary .arrow{transform:rotate(180deg)!important}}
`;
    function duration(row) {
      if (!row.start || (!row.end && !['running','waiting'].includes(row.status))) return '—';
      const sec = Math.max(0, Math.floor(((row.end || Date.now()) - row.start) / 1000));
      return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2,'0');
    }
    const arrow = () => glyph('arrow', 16, 'arrow');
    const badge = n => h('span', { className: 'badge' }, n);
    const active = row => row.status === 'running' || row.status === 'waiting';
    const inPool = row => row.status === 'sleep' || (row.status === 'stopped' && row.resumable);
    function progressAgo(at) {
      if (!Number.isFinite(at)) return '';
      const sec = Math.max(0, Math.floor((Date.now() - at) / 1000));
      if (sec < 60) return sec + ' 秒前';
      const minutes = Math.floor(sec / 60);
      if (minutes < 60) return minutes + ' 分钟前';
      const hours = Math.floor(minutes / 60);
      return hours < 24 ? hours + ' 小时前' : Math.floor(hours / 24) + ' 天前';
    }
    function Supervision({ row }) {
      const s = row.supervision;
      const at = Number.isFinite(s?.lastProgressAt) ? s.lastProgressAt : null;
      const [, tick] = useState(0);
      useEffect(() => {
        if (at == null) return;
        const id = setInterval(() => tick(v => v + 1), 1000);
        return () => clearInterval(id);
      }, [at]);
      if (!active(row) || !s || !supervisionLabels[s.level] || row.waiting === 'waiting_approval') return null;
      const abnormal = s.level !== 'normal';
      const corrections = Number.isFinite(s.corrections) ? Math.max(0, Math.trunc(s.corrections)) : 0;
      return h('div', { className: 'supervision', 'data-level': s.level, role: 'status' },
        h('span', { className: 'sv-level' }, '监管等级 ', h('b', null, supervisionLabels[s.level])),
        at != null && h('span', { className: 'sv-progress', title: new Date(at).toLocaleString('zh-CN') }, '最近进展 ', progressAgo(at)),
        abnormal && s.reason && h('span', { className: 'sv-reason', title: String(s.reason) }, '原因：', String(s.reason)),
        abnormal && h('span', { className: 'sv-corrections' }, '纠偏 ', corrections, ' 次'));
    }
    function ProgressTime({ start }) {
      const [, tick] = useState(0);
      useEffect(() => {
        if (!start) return;
        const id = setInterval(() => tick(v => v + 1), 1000);
        return () => clearInterval(id);
      }, [start]);
      return h('span', null, '用时 ', duration({ status: 'running', start }));
    }
    function agent(row, compact) {
      const { title, group, status, model, percent } = row;
      const name = h('div', { className: 'name' },
        group && h('div', { className: 'inline branch' }, glyph('branch', 14), h('span', { className:'one-line', title:group }, group)), h('b', { className:'one-line', title }, title));
      const desc = h('div', { className: 'model' },
        h('div', { className:'model-name', title:model?.model }, model?.model || '模型未知'),
        h('div', { className: 'muted' }, [model?.provider, effortName(model), !row.requested && model?.model && '配置值'].filter(Boolean).join(' · ')));
      const usage = percent == null ? '—' : percent + '%';
      const path = h('div', { className: 'body path' }, h('small', null, '会话名称'), title,
        h('small', null, '模型'), model?.model || '模型未知', h('small', null, '实际工作目录'), row.cwd || '目录未知');
      if (compact) return h('details', { className: 'task', key: row.id },
        h('summary', { className: 'entry' }, name, desc, h('small', null, '上下文 ', usage), h('small', null, duration(row)),
          h('span', { className: 'inline more' }, '详情', arrow())), path);
      const state = row.waiting === 'waiting_approval' ? '等待授权' : row.waiting === 'waiting_input' ? '等待输入' : labels[status];
      return h('article', { key: row.id, 'data-state': status },
        h('div', { className: 'line' }, name, h('span', { className: 'inline tag', key: state },
          status === 'running' ? h('span', { className: 'bars', 'aria-hidden': true }, h('i'), h('i'), h('i')) : glyph(status, 14), state)), desc,
        h('div', { className: 'line muted' }, h('span', null, '上下文 ', usage), h(ProgressTime, { start: row.start })),
        h(Supervision, { row }),
        h('div', { className: 'track' }, h('div', { style: { width: (percent || 0) + '%', background: percent >= 90 ? '#f05264' : percent >= 75 ? '#ef920b' : undefined } })),
        h('details', { className: 'task' }, h('summary', null, '任务详情', arrow()), path));
    }
    function project([path, rows]) {
      const live = rows.filter(active);
      return h('div', { className: 'project', key: path },
        h('div', { className: 'project-head' }, h('span', { className: 'folder' }, glyph('folder', 22)),
          h('div', null, h('h3', null, path.split(/[\\/]/).filter(Boolean).pop() || path), h('div', { className: 'path muted' }, path))),
        live.length > 0 && h('div', { className: 'grid' }, live.map(row => agent(row, false))),
        ['failed','stopped','completed','sleep'].map(status => {
          const list = rows.filter(r => r.status === status).sort((a,b) => (b.end || 0) - (a.end || 0));
          return list.length ? h('details', { key: status, className: 'bucket', 'data-state': status, open: status === 'failed' },
            h('summary', null, h('span', { className: 'inline' }, glyph(status), labels[status], badge(list.length)), arrow()),
            h('div', { className: 'body' }, list.map(row => agent(row, true)))) : null;
        }));
    }
    function stat(rows, status, index) {
      const count = rows.filter(r => r.status === status || (status === 'completed' && r.status === 'sleep' && r.reason === 'completed')).length;
      return h('div', { className: 'box', 'data-state': status, key: status, style: { animationDelay: index * 55 + 'ms' } },
        h('div', { className: 'inline' }, h('span', { className: 'symbol' }, glyph(status, 19)), labels[status]),
        h('div', { className: 'count', key: count }, count));
    }
    const effortName = model => model?.reasoningEffort ? model.reasoningEffort[0].toUpperCase() + model.reasoningEffort.slice(1) : '';
    const stateName = row => row.waiting === 'waiting_approval' ? '等待授权' : row.waiting === 'waiting_input' ? '等待输入' : labels[row.status];
    const pct = row => row.percent == null ? '—' : row.percent + '%';
    const shortModel = row => row.model?.model
      ? row.model.model.split('/').pop()
      : row.status==='running' ? '正在获取模型' : '模型未知';

    function AgentInfo({ row, close }) {
      const ref = React.useRef(null);
      useEffect(() => { ref.current.showModal(); }, []);
      const fields = [
        ['当前状态',stateName(row)], ['调度来源',row.direct||!row.parentId?'Codex':'DSH 主会话'], ['父会话',row.group || '—'],
        ['模型',row.model?.model || '模型未知'], ['提供方',row.model?.provider || '—'],
        ['思考等级',effortName(row.model) || '—'], ['上下文',pct(row)],
        ['用时',duration(row)], ['实际工作目录',row.cwd],
      ];
      return h('dialog', { ref, onClose: close, 'aria-label': row.title + ' 详情' },
        h('div',{className:'line'},h('b',null,row.title),h('button',{onClick:close,'aria-label':'关闭详情'},glyph('close'))),
        h('dl',null,fields.map(([label,value]) => h(React.Fragment,{key:label},h('dt',null,label),h('dd',null,value)))),
        h('small',null,'只读详情', !row.requested && row.model ? ' · 模型为配置值' : ''));
    }

    // Measure the actual ports, including the vertical layout inside a narrow DSH sidebar.
    function Wires({ phases }) {
      const svg = React.useRef(null);
      const [lines, setLines] = useState([]);
      React.useLayoutEffect(() => {
        const el = svg.current.parentElement;
        function measure() {
          const bounds = el.getBoundingClientRect();
          const box = node => {
            const r = node.getBoundingClientRect();
            return { x: r.left + r.width / 2 - bounds.left, y: r.top + r.height / 2 - bounds.top,
              top:r.top - bounds.top, bottom:r.bottom - bounds.top };
          };
          const hub=box(el.querySelector('.hub'));
          const ports=[...el.querySelectorAll('.port')].map(box);
          const vertical=Math.abs(ports[0].y-ports[1].y)>5;
          const curves=ports.map((end,i)=>{
            const y=hub.bottom;
            if (vertical) {
              const trunk=end.x-10-6*i, x=hub.x-24+16*i, bend=y+10+i*4;
              return 'M'+x+' '+y+' V'+(bend-6)+' Q'+x+' '+bend+' '+(x-7)+' '+bend+' H'+(trunk+9)+' Q'+trunk+' '+bend+' '+trunk+' '+(bend+9)+' V'+(end.y-9)+' Q'+trunk+' '+end.y+' '+(trunk+9)+' '+end.y+' H'+end.x;
            }
            const x=hub.x+(i-1.5)*Math.min(54,hub.x/7), mid=y+(end.y-y)*(i===0||i===3 ? .34 : .66), dir=Math.sign(end.x-x);
            if (Math.abs(end.x-x)<2) return 'M'+x+' '+y+' V'+end.y;
            return 'M'+x+' '+y+' V'+(mid-17)+' Q'+x+' '+mid+' '+(x+dir*17)+' '+mid+' H'+(end.x-dir*17)+' Q'+end.x+' '+mid+' '+end.x+' '+(mid+17)+' V'+end.y;
          });
          setLines(curves);
        }
        measure();
        const observer=new ResizeObserver(measure);
        observer.observe(el);
        observer.observe(el.querySelector('.hub'));
        return () => observer.disconnect();
      }, []);
      return h('svg',{className:'wire-layer',ref:svg,'aria-hidden':true},lines.map((d,i)=>{
        const phase=phases[i];
        const back=phase==='return', flowing=back || ['running','start','wake'].includes(phase);
        const color=back?'#03ae83':phase==='waiting'?'#ef9716':phase==='empty'?'var(--muted)':['#3878ef','#009f94','#9159eb','#dc6a35'][i];
        return h('g',{key:i+'-'+(flowing&&!back?'running':phase),stroke:color,fill:'none',strokeLinecap:'round'},
          h('path',{d,strokeWidth:7,opacity:.07}),
          h('path',{d,strokeWidth:1.9,opacity:flowing ? .65 : .28,strokeDasharray:back||!flowing?'5 6':undefined}),
          flowing && h('g',{className:'packet'+(back?' back':''),style:{offsetPath:'path("'+d+'")',animationDuration:back?'1.6s':i===1||i===2?'1.85s':'2.45s'}},
            h('circle',{r:8,fill:color,opacity:.16,stroke:'none'}),
            h('circle',{r:4.6,fill:color,stroke:'var(--bg)',strokeWidth:1.4})));
      }));
    }
    function routeCard(row, phase, inspect) {
      if (!row) return h('div',{className:'node vacant'},glyph('waiting',20),h('b',null,'空闲位置'),h('small',null,'等待 Codex 调度'));
      const text = {start:'已派发',wake:'已唤醒',return:'回流中'}[phase] || stateName(row);
      return h('button',{className:'node',key:row.id,'data-state':phase==='return'?'completed':row.status,onClick:()=>inspect(row.id)},
        h('div',{className:'line'},
          h('span',{className:'inline'},h('span',{className:'av'},glyph(row.parentId?'branch':'cube',20)),h('b',{className:'one-line',title:row.title},row.parentId?row.title:'DSH 主会话')),
          h('span',{className:'inline tag'},row.status==='running'?h('span',{className:'bars'},h('i'),h('i'),h('i')):glyph(phase==='return'?'completed':row.status,14),text)),
        h('div',{className:'muted'},
          h('span',{className:'model-name',title:row.model?.model},shortModel(row)),
          row.model?.model && h('div',null,[effortName(row.model), !row.requested && '配置值'].filter(Boolean).join(' · '))),
        h(Supervision,{row}),
        h('div',null,h('div',{className:'line muted'},h('span',null,'上下文 ',pct(row)),active(row)?h(ProgressTime,{start:row.start}):duration(row)),
          h('div',{className:'track'},h('div',{style:{width:(row.percent||0)+'%',background:row.percent>=90?'#ed5264':row.percent>=75?'#ef9716':'var(--wire)'}}))));
    }
    function RouteEvents({ root, agents, live }) {
      const events=[root,...agents].flatMap(r=>r.events || []).sort((a,b)=>b.at-a.at).slice(0,12);
      const latest=events[0];
      const count=latest && events.filter(e=>e.at===latest.at).length;
      const status = latest ? latest.text+(count>1?' 等 '+count+' 项':'')
        : live.length?'正在协作 · '+live.map(r=>r.title).join('、'):active(root)?'DSH 主会话 · '+stateName(root):'最近状态 · '+stateName(root);
      const message=h('div',{className:'inline route-log',key:latest?.at,role:'status'},glyph('running'),
        latest && h('time',null,new Date(latest.at).toLocaleTimeString('zh-CN')),
        h('span',{className:'one-line',title:status},status));
      if (events.length<2) return message;
      return h('details',null,
        h('summary',{title:'展开最近的调度事件',style:{paddingRight:16}},message,arrow()),
        h('div',{className:'route-events'},events.map(e=>h('div',{className:'inline route-log',key:e.id+'-'+e.at},
          h('time',null,new Date(e.at).toLocaleTimeString('zh-CN')),e.text))));
    }
    function Route({ root, agents: children, inspect }) {
      const prior=React.useRef([]);
      const live=children.filter(active);
      const returning=children.filter(r=>r.motion==='return');
      const shown=[...live,...returning].slice(0,3);
      const bays=[0,1,2].map(i=>shown.find(r=>r.id===prior.current[i]));
      for (const r of shown) if (!bays.includes(r)) bays[bays.indexOf(undefined)]=r;
      React.useLayoutEffect(()=>{prior.current=bays.map(r=>r?.id)});
      const positions=[root,...bays];
      const phases=positions.map(r=>r?.motion || r?.status || 'empty');
      const rest=children.filter(r=>!shown.includes(r));
      const wake=shown.find(r=>r.motion==='wake');
      const hubText=wake?'已唤醒 · '+wake.title:returning.length?'接收结果 · '+returning.length+' 个子代理':
        (live.length || active(root))?'正在协调任务':'暂无执行中的任务';
      return h('div',{className:'route'},
        h('div',{className:'line route-head'},h('b',{className:'one-line',title:root.title},root.title),
          h('div',{className:'capacity'},'执行位置',h('b',null,(live.length+Number(active(root)))+' / 4'),
            positions.map((r,i)=>h('i',{key:i,className:r?.status==='waiting'?'wait':r&&active(r)?'on':''})))),
        h('div',{className:'route-map'},
          h(Wires,{phases}),
          h('div',{className:'legend inline'},h('i'),'派发',h('i'),'回流'),
          h('div',{className:'hub'},
            h('span',{className:'av'},glyph('terminal',22)),
            h('span',{style:{minWidth:0,overflowWrap:'anywhere',marginRight:'auto'}},
              h('b',null,root.parentId?'上级代理':'Codex · 项目主代理'),h('small',{className:'one-line',title:hubText},hubText)),
            (live.length>0 || active(root)) && h('span',{className:'bars'},h('i'),h('i'),h('i'))),
          h('div',{className:'route-slots'},positions.map((row,i)=>h('div',{className:'bay',key:i,'data-phase':phases[i]},
            h('span',{className:'port'}),routeCard(row,phases[i],inspect))))),
        h(RouteEvents,{root,agents:children,live}),
        ['failed','stopped','sleep','completed','running','waiting'].map(s=>{
          const list=rest.filter(r=>(inPool(r)?'sleep':r.status)===s);
          if (!list.length) return null;
          return h('div',{className:'pool',key:s,'data-state':s},
            h('div',{className:'line pool-head'},
              h('div',{className:'inline'},glyph(s),s==='sleep'?'休眠池':labels[s],badge(list.length)),
              s==='sleep' && h('small',null,'上下文用量 · 点击查看详情')),
            h('div',{className:'sleepers'},list.map(r=>h('button',{key:r.id,'data-state':r.status,onClick:()=>inspect(r.id)},
              h('div',{className:'line'},glyph('branch',15),h('span',{className:'one-line',title:r.title},r.title),arrow()),
              s==='sleep' && r.status==='stopped' && h('span',{className:'inline tag'},glyph('stopped',14),labels.stopped),
              s==='sleep' && h('div',{className:'usage'},
                h('div',{className:'track',title:'上下文用量 '+pct(r)},h('div',{style:{width:(r.percent??0)+'%',background:r.percent>=90?'#ed5264':r.percent>=75?'#ef9716':'var(--tone)'}})),
                h('span',{title:'上下文用量'},pct(r)),
                h('b',{title:'思考等级'},effortName(r.model)||'—'))))));
        }));
    }
    function RouteProject({ path, rows, inspect }) {
      const byParent=new Map();
      for (const r of rows) if (r.parentId) {
        if (!byParent.has(r.parentId)) byParent.set(r.parentId,[]);
        byParent.get(r.parentId).push(r);
      }
      const roots=rows.filter(r=>!r.topic && (!r.parentId||byParent.has(r.id)));
      const topics=rows.filter(r=>r.topic);
      return h('div',{className:'project routing'},
        h('div',{className:'project-head'},h('span',{className:'folder'},glyph('folder',22)),
          h('div',null,h('h3',null,path.split(/[\\/]/).filter(Boolean).pop()||path),h('div',{className:'path muted'},path))),
        roots.map(root=>h(Route,{key:root.id,root,agents:byParent.get(root.id)||[],inspect})),
        topics.length>0 && h('div',{className:'grid'},topics.map(r=>agent(r,false))));
    }
    function AgentDialog({ id, rows, close }) {
      const row=rows.find(r=>r.id===id);
      return row?h(AgentInfo,{row,close}):null;
    }
    function Panel() {
      const [routes,setRoutes]=useState(true);
      const [filter,setFilter]=useState('');
      const [selected,inspect]=useState(null);
      const [data, setData] = useState(null), [error, setError] = useState(false), [notice, notify] = useState('');
      const [rev, refresh] = useState(0);
      const previous = React.useRef(new Map());
      useEffect(() => {
        const controller = new AbortController();
        let timer, clearMotion;
        async function update() {
          try {
            const res = await fetch('/api/dsh-agent-monitor', { credentials: 'same-origin', signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) });
            if (!res.ok) throw Error();
            const snapshot = await res.json();
            if (controller.signal.aborted) return;
            const now=Date.now();
            const changed=[];
            for (const row of snapshot.rows) {
              const old=previous.current.get(row.id);
              row.events=old?.events || [];
              let text;
              const waking=row.wake && row.start!==old?.start;
              // An agent can wake and finish between two idle snapshots.
              const completedBetweenPolls=old && row.end && row.end>(old.end || 0) && row.start!==old.start;
              if (old && (active(old) || completedBetweenPolls) && !active(row)) {
                changed.push(row);
                if (row.reason==='completed') row.motion='return';
                const resumed=completedBetweenPolls && inPool(old) && row.direct;
                text=row.title+' · '+(resumed?'唤醒后':'')+(row.motion?(row.status==='sleep'?'结果已回流，进入休眠':'结果已回流'):stateName(row));
              } else if (active(row) && (old?.status!==row.status || waking)) {
                if (row.status==='running') {
                  row.motion=waking || (old && inPool(old)) ? 'wake' : 'start';
                  text=(row.parentId?(row.direct?'Codex ':'DSH 主会话')+(row.motion==='wake'?'唤醒':'派发'):'Codex 委派')+' · '+row.title;
                } else text=row.title+' · '+stateName(row);
              } else if (old?.motion && now-old.events[0].at<2000) row.motion=old.motion;
              if (text) row.events=[{id:row.id,at:now,text},...row.events.slice(0,11)];
            }
            if (changed.length) notify({
              state: changed.some(r => r.status === 'failed') ? 'failed' : changed.some(r => r.status === 'stopped') ? 'stopped' : 'completed',
              text: changed.map(r => r.title + ' · ' + (r.reason === 'completed' ? '已完成' : labels[r.status])).join('，'),
            });
            for (const row of snapshot.rows) if (row.historical) row.title += ' · Codex 历史';
            previous.current = new Map(snapshot.rows.map(r => [r.id, r]));
            clearTimeout(clearMotion);
            if (snapshot.rows.some(r=>r.motion)) clearMotion=setTimeout(()=>{
              setData(old=>old && ({...old,rows:old.rows.map(r=>r.motion?{...r,motion:null}:r)}));
            },2000);
            setData({ ...snapshot, time: new Date().toLocaleTimeString('zh-CN') }); setError(false);
          } catch { if (!controller.signal.aborted) setError(true); }
          if (!controller.signal.aborted) timer = setTimeout(update, [...previous.current.values()].some(active) ? 1000 : 3000);
        }
        update(); return () => { clearTimeout(timer); clearTimeout(clearMotion); controller.abort(); };
      }, [rev]);
      useEffect(() => { const timer = setTimeout(() => notify(''), 6500); return () => clearTimeout(timer); }, [notice]);
      const projects = new Map();
      const projectById=new Map();
      for (const r of data?.rows || []) {
        const root = projectById.get(r.parentId) || r.projectRoot || r.cwd;
        projectById.set(r.id,root);
        if (!projects.has(root)) projects.set(root, []);
        projects.get(root).push(r);
      }
      const paths = [...projects.keys()].sort((a,b)=>a.localeCompare(b,'zh-CN'));
      const name = path => path.split(/[\\/]/).filter(Boolean).pop() || path;
      const chosen = projects.has(filter) ? filter : '';
      const groups = chosen ? new Map([[chosen,projects.get(chosen)]]) : projects;
      const rows = chosen ? projects.get(chosen) : data?.rows || [];
      const live = [], history = [];
      for (const pair of groups) (pair[1].some(active) ? live : history).push(pair);
      const display=([path,list])=>routes?h(RouteProject,{key:path,path,rows:list,inspect}):project([path,list]);
      return h('div', { className: 'dam' }, h('style', null, css), h('section', null,
        h('header', null,
          h('div', { className: 'line' }, h('span', { className: 'brand' }, glyph('running', 24)), h('strong', null, 'Agent 监控'),
            h('div',{className:'views'},[true,false].map(v=>h('button',{key:String(v),'aria-pressed':v===routes,onClick:()=>setRoutes(v)},v?'路由':'卡片')))),
          h('div', { className: 'line' }, h('small', { className: 'inline' },
            h('i', { className: 'lamp', 'data-state': error ? 'failed' : data ? 'running' : 'waiting' }),
            error ? '连接中断' : data ? '更新于 ' + data.time : '正在连接'),
          h('button', { onClick: () => refresh(v => v + 1) }, h('span', { key: rev, className: rev ? 'spin' : '' }, glyph('refresh', 15)), '刷新'))),
        error && h('div', { className: 'notice' }, '连接中断，正在重试。', data && '当前显示上次快照。'),
        data?.partial && h('div', { className: 'notice' }, '部分会话暂不可用，统计可能不完整。'),
        !routes && notice && h('div', { className: 'toast', role: 'status', 'data-state': notice.state, key: notice.text }, glyph(notice.state, 20), notice.text),
        data && h('label',{className:'project-filter'},glyph('folder',18),'项目',
          h('select',{'aria-label':'筛选项目',value:chosen,title:chosen || '全部项目',onChange:e=>{setFilter(e.target.value);inspect(null);notify('');}},
            h('option',{value:''},'全部项目（'+paths.length+'）'),
            paths.map(path=>h('option',{key:path,value:path,title:path},
              paths.some(p=>p!==path && name(p)===name(path)) ? path : name(path))))),
        data && h('div', { className: 'stats' }, ['running','waiting','completed','failed'].map((s,i) => stat(rows,s,i))),
        data && (!routes || !rows.length) && !live.length && !error && !data.partial && h('div', { className: 'idle' },
          h('div', null, h('b', null, '暂无活跃任务'), h('small', null, '正在监听 Codex 委派')),
          h('div', { className: 'radar', 'aria-hidden': true })),
        routes ? [...groups].sort((a,b)=>Number(b[1].some(active))-Number(a[1].some(active))).map(display) : live.map(display),
        selected && h(AgentDialog,{id:selected,rows,close:()=>inspect(null)}),
        !routes && history.length > 0 && h('details', { className: 'history', open: !live.length },
          h('summary', null, h('span', { className: 'inline' }, glyph('history', 19), '历史项目', badge(history.length),
            history.some(([,list]) => list.some(r => r.status === 'failed')) && h('span', { className: 'tag', 'data-state': 'failed' }, '有异常')), arrow()),
          h('div', { className: 'body' }, history.map(display))),
        h('footer', null, '仅显示 Codex 委派的会话及子 Agent · 活跃时每秒刷新 · 已完成含最近一轮成功的休眠 Agent')));
    }
    function apply(ctx) {
      ctx.effect(() => {
        const sidebar = ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({ name: 'sidebar.panellist', id: key, order: 41, label: () => 'Agent 监控' }, Icon));
        const main = ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key }, Panel));
        return () => { main(); sidebar(); };
      }, 'dsh-agent-plugin:panel');
    }
    return { apply, inject: ['slots'], name: '@local/dsh-agent-plugin' };
  },
});
