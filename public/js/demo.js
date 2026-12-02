// Panel pro prezentaci (zobrazí se jen s ?demo=1).
// Volá ovládání mocku ParkData (mock/parkdata-mock.ts):
//   POST /mock/lots/:id/fill   zaplní parkoviště → server pošle LOT_FULL a náhradu
//   POST /mock/down | /mock/up výpadek ParkData → stale data, warning PARTNER_UNAVAILABLE / RECOVERED
import * as ui from './ui.js';

/**
 * @param {{mockUrl:string, targetLot:() => ({lotId:string, name:string}|null)}} opts
 */
export function initDemoPanel({ mockUrl, targetLot }) {
  const panel = document.createElement('div');
  panel.className = 'demo-panel';
  panel.setAttribute('role', 'group');
  panel.setAttribute('aria-label', 'Ovládání ukázky');
  panel.innerHTML = `
    <span class="demo-title">Ukázka</span>
    <button type="button" class="btn" data-demo="fill">Zaplnit parkoviště</button>
    <button type="button" class="btn" data-demo="down">Vypnout ParkData</button>
    <button type="button" class="btn" data-demo="up">Zapnout ParkData</button>`;
  document.querySelector('.map-wrap').append(panel);

  // Mock běží na jiném portu → no-cors (odpověď nepřečteme, ale požadavek dojde).
  const post = (path) => fetch(`${mockUrl}${path}`, { method: 'POST', mode: 'no-cors' });

  panel.addEventListener('click', async (e) => {
    const action = e.target.closest('[data-demo]')?.dataset.demo;
    if (!action) return;
    try {
      if (action === 'fill') {
        const lot = targetLot();
        if (!lot) return ui.toast('info', 'Není co zaplnit', 'Nejdřív zadej polohu a cíl.');
        await post(`/mock/lots/${encodeURIComponent(lot.lotId)}/fill`);
        ui.toast('info', `Ukázka: ${lot.name} je plné`, 'Server se to dozví při příštím obnovení dat (do 15 s).');
      } else {
        await post(`/mock/${action}`);
        ui.toast('info', action === 'down' ? 'Ukázka: ParkData vypnuto' : 'Ukázka: ParkData zapnuto', 'Projeví se při příštím obnovení dat (do 15 s).');
      }
    } catch {
      ui.toast('error', 'Mock ParkData neodpovídá', `Běží npm run mock:parkdata na ${mockUrl}?`);
    }
  });
}
