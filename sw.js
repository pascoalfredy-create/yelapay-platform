// ─────────────────────────────────────────────────────────────
// YelaPay+ Service Worker — Cache offline completo
// Guarda os recursos da app no telemóvel. Os caminhos são relativos ao
// sítio onde a app está (Cloudflare na raiz, GitHub Pages em /yelapay-platform/).
// ─────────────────────────────────────────────────────────────

const CACHE_NAME = 'yelapay-v11';
const SCOPE = self.registration ? self.registration.scope : self.location.href.replace(/sw\.js$/, '');
const at = p => new URL(p, SCOPE).href;
const OFFLINE_URL = at('./');

// Recursos a guardar em cache (app shell)
const CACHE_URLS = [
  at('./'),
  at('index.html'),
  at('demo-api.js'),
  at('qrcode.js'),
  at('jsQR.js'),
  at('manifest.json'),
  at('fonts/inter-var-latin.woff2'),
];

// Instalar — guardar recursos em cache
self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(CACHE_URLS).catch(err => {
        console.warn('YelaPay+ SW: alguns recursos não foram cacheados:', err);
      });
    }).then(() => self.skipWaiting())
  );
});

// Activar — limpar caches antigas
self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k.startsWith('yelapay-') && k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

// Fetch — servir do cache quando offline
self.addEventListener('fetch', event => {
  const url = new URL(event.request.url);

  // Pedidos à API — sempre pela rede, nunca da cache.
  // Sem rede devolve 503 explícito: a app trata isso como "offline" e põe o
  // pagamento na fila. (Antes devolvia 200 com [], o que fazia um pagamento
  // falhado parecer aceite.)
  if(url.pathname.includes('/api/')){
    event.respondWith(
      fetch(event.request).catch(() =>
        new Response(JSON.stringify({ error: 'offline', offline: true }), {
          status: 503,
          headers: {'Content-Type': 'application/json'}
        })
      )
    );
    return;
  }

  // Só fazemos cache de GETs; tudo o resto vai directo à rede.
  if(event.request.method !== 'GET') return;

  // Fontes Google — cache first
  if(url.hostname.includes('fonts.googleapis.com') || url.hostname.includes('fonts.gstatic.com')){
    event.respondWith(
      caches.match(event.request).then(cached => {
        if(cached) return cached;
        return fetch(event.request).then(response => {
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
          return response;
        }).catch(() => new Response('', {status: 200}));
      })
    );
    return;
  }

  // Páginas (HTML) — rede primeiro, para receber versões novas; sem rede, a cópia guardada.
  if(event.request.mode === 'navigate'){
    event.respondWith(
      fetch(event.request).then(response => {
        if(response.ok){
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      }).catch(() => caches.match(event.request).then(c => c || caches.match(OFFLINE_URL)))
    );
    return;
  }

  // Restantes recursos da app — cache primeiro, rede como alternativa
  event.respondWith(
    caches.match(event.request).then(cached => {
      if(cached) return cached;
      return fetch(event.request).then(response => {
        if(response.ok && url.origin === self.location.origin){
          const clone = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, clone));
        }
        return response;
      });
    })
  );
});

// Sincronização em background quando rede volta
self.addEventListener('sync', event => {
  if(event.tag === 'sync-transactions'){
    event.waitUntil(syncPendingTransactions());
  }
});

async function syncPendingTransactions(){
  // Notificar a app para sincronizar
  const clients = await self.clients.matchAll();
  clients.forEach(client => client.postMessage({type: 'SYNC_NOW'}));
}
