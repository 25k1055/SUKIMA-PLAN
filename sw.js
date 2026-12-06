/* Agenda & Acta service worker — アプリ本体をキャッシュしてオフラインでも起動 + 通知の受信 */
const V='agenda-and-acta-v14';   // アプリを更新したら v13, v14… に変える
const ASSETS=['./','./ai_project.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./icon-maskable-512.png'];
self.addEventListener('install',e=>{
  e.waitUntil(caches.open(V).then(c=>c.addAll(ASSETS)).then(()=>self.skipWaiting()));
});
self.addEventListener('activate',e=>{
  e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));
});
self.addEventListener('fetch',e=>{
  const r=e.request;
  if(r.method!=='GET'||new URL(r.url).origin!==location.origin)return;   // 外部への通信（通知サーバーなど）は対象外
  e.respondWith(caches.match(r,{ignoreSearch:true}).then(hit=>{
    const net=fetch(r).then(res=>{
      if(res&&res.ok){const cp=res.clone();caches.open(V).then(c=>c.put(r,cp))}
      return res;
    }).catch(()=>hit||caches.match('./ai_project.html'));
    return hit||net;
  }));
});

/* ---- 通知（サーバーからのWeb Push） ---- */
self.addEventListener('push',e=>{
  let d={};
  try{d=e.data?e.data.json():{}}catch(_){d={body:e.data?e.data.text():''}}
  e.waitUntil(self.registration.showNotification(d.title||'Agenda & Acta',{
    body:d.body||'',tag:d.tag||undefined,icon:'icon-192.png',badge:'icon-192.png',
    data:{url:d.url||'./ai_project.html'}
  }));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const url=(e.notification.data&&e.notification.data.url)||'./ai_project.html';
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(list=>{
    for(const c of list){
      if('focus' in c){c.postMessage({go:url});return c.focus()}   // 開いているアプリがあれば、そこで該当画面へ
    }
    return self.clients.openWindow(url);
  }));
});
