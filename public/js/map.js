// Mapa (Leaflet + OpenStreetMap): poloha řidiče, cíl, parkoviště a trasa.
/* global L */
import { escapeHtml, formatDistance, formatMinutes, formatPercent, probabilityClass } from './format.js';

export class ParkingMap {
  #map;
  #meMarker = null;
  #destMarker = null;
  #radiusCircle = null;
  #lotMarkers = new Map(); // lotId → L.Marker
  #driveLine = null;
  #walkLine = null;
  #canChoose = false;

  /**
   * @param {HTMLElement} el
   * @param {{center:[number,number], zoom:number}} view
   * @param {{onClick, onPositionDrag, onDestinationDrag, onLotClick, onChoose}} handlers
   */
  constructor(el, view, handlers) {
    this.el = el;
    this.handlers = handlers;
    this.#map = L.map(el, { zoomControl: true, tap: true }).setView(view.center, view.zoom);
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    }).addTo(this.#map);

    this.#map.on('click', (e) => handlers.onClick?.({ lat: e.latlng.lat, lon: e.latlng.lng }));
  }

  /** Kurzor „zaměřovač“, když klik do mapy něco nastaví. */
  setPicking(on) {
    this.el.classList.toggle('picking', on);
  }

  setPosition(pos) {
    const latlng = [pos.lat, pos.lon];
    if (!this.#meMarker) {
      this.#meMarker = L.marker(latlng, {
        draggable: true,
        keyboard: false,
        zIndexOffset: 1000,
        icon: L.divIcon({ className: '', html: '<div class="pin me"></div>', iconSize: [20, 20], iconAnchor: [10, 10] }),
      })
        .bindTooltip('Tady jsi (můžeš přetáhnout)', { direction: 'top', offset: [0, -10] })
        .addTo(this.#map);
      this.#meMarker.on('dragend', () => {
        const ll = this.#meMarker.getLatLng();
        this.handlers.onPositionDrag?.({ lat: ll.lat, lon: ll.lng });
      });
    } else {
      this.#meMarker.setLatLng(latlng);
    }
    this.#updateLines();
  }

  setDestination(dest, radiusM) {
    const latlng = [dest.lat, dest.lon];
    if (!this.#destMarker) {
      this.#destMarker = L.marker(latlng, {
        draggable: true,
        keyboard: false,
        zIndexOffset: 900,
        icon: L.divIcon({ className: '', html: '<div class="pin dest"></div>', iconSize: [20, 20], iconAnchor: [10, 10] }),
      })
        .bindTooltip('Cíl (můžeš přetáhnout)', { direction: 'top', offset: [0, -10] })
        .addTo(this.#map);
      this.#destMarker.on('dragend', () => {
        const ll = this.#destMarker.getLatLng();
        this.handlers.onDestinationDrag?.({ lat: ll.lat, lon: ll.lng });
      });
      this.#radiusCircle = L.circle(latlng, {
        radius: radiusM, color: '#1f5fd6', weight: 1, opacity: 0.45, fillOpacity: 0.04, interactive: false,
      }).addTo(this.#map);
    } else {
      this.#destMarker.setLatLng(latlng);
      this.#radiusCircle.setLatLng(latlng).setRadius(radiusM);
    }
    this.#updateLines();
  }

  /** Posune mapu na bod (třeba po výběru adresy). */
  showPoint(pos, bottomPadPx = 0) {
    this.#panToWithPad(L.latLng(pos.lat, pos.lon), bottomPadPx, Math.max(this.#map.getZoom(), 15));
  }

  /**
   * Vykreslí parkoviště. Značky se znovu používají (podle lotId), aby mapa neblikala.
   * Čísla značek odpovídají pořadí v seznamu.
   */
  renderLots(items, { recommendedId, chosenId, canChoose }) {
    this.#canChoose = canChoose;
    const seen = new Set();
    items.forEach((item, index) => {
      seen.add(item.lotId);
      const isChosen = item.lotId === chosenId;
      const cls = ['lot-marker', probabilityClass(item), item.lotId === recommendedId ? 'recommended' : '', isChosen ? 'chosen' : ''].join(' ');
      const size = isChosen ? 38 : 32;
      const iconKey = `${cls}|${index}`;

      let marker = this.#lotMarkers.get(item.lotId);
      if (!marker) {
        marker = L.marker([item.lat, item.lon], { title: item.name, riseOnHover: true }).addTo(this.#map);
        marker.on('click', () => this.handlers.onLotClick?.(marker.lotId));
        marker.bindPopup(() => this.#popupEl(marker), { autoPanPaddingBottomRight: [20, 20] });
        this.#lotMarkers.set(item.lotId, marker);
      } else {
        marker.setLatLng([item.lat, item.lon]);
      }
      if (marker.iconKey !== iconKey) {
        marker.iconKey = iconKey;
        marker.setIcon(L.divIcon({
          className: '',
          html: `<div class="${cls}"><span>${index + 1}</span></div>`,
          iconSize: [size, size],
          iconAnchor: [size / 2, size],
          popupAnchor: [0, -size],
        }));
      }
      marker.lotId = item.lotId;
      marker.lotItem = item;
      marker.isChosen = isChosen;
      marker.setZIndexOffset(isChosen ? 800 : item.lotId === recommendedId ? 700 : 0);

      // Otevřená bublina ukazuje aktuální čísla.
      if (marker.isPopupOpen()) marker.getPopup().setContent(this.#popupEl(marker));
    });

    for (const [lotId, marker] of this.#lotMarkers) {
      if (!seen.has(lotId)) {
        marker.remove();
        this.#lotMarkers.delete(lotId);
      }
    }

    this.chosenId = chosenId;
    this.#updateLines();
  }

  focusLot(lotId, bottomPadPx = 0) {
    const marker = this.#lotMarkers.get(lotId);
    if (!marker) return;
    this.#panToWithPad(marker.getLatLng(), bottomPadPx);
    setTimeout(() => marker.openPopup(), 250);
  }

  /** Zobrazí polohu, cíl i parkoviště. bottomPadPx = kolik mapy zakrývá panel. */
  fitAll(bottomPadPx = 0) {
    const points = [];
    if (this.#meMarker) points.push(this.#meMarker.getLatLng());
    if (this.#destMarker) points.push(this.#destMarker.getLatLng());
    for (const m of this.#lotMarkers.values()) points.push(m.getLatLng());
    if (points.length === 1) return this.#panToWithPad(points[0], bottomPadPx, 15);
    if (points.length < 2) return;
    this.#map.fitBounds(L.latLngBounds(points), {
      paddingTopLeft: [50, 70],
      paddingBottomRight: [50, 40 + bottomPadPx],
      maxZoom: 16,
    });
  }

  closePopup() {
    this.#map.closePopup();
  }

  invalidateSize() {
    this.#map.invalidateSize();
  }

  // ---------------------------------------------------------------- interní

  /** Vystředí bod do viditelné části mapy (nad vysouvacím panelem). */
  #panToWithPad(latlng, bottomPadPx, zoom = this.#map.getZoom()) {
    const pt = this.#map.project(latlng, zoom).add([0, bottomPadPx / 2]);
    this.#map.setView(this.#map.unproject(pt, zoom), zoom, { animate: true });
  }

  #updateLines() {
    const chosen = this.chosenId ? this.#lotMarkers.get(this.chosenId) : null;
    if (!chosen || !this.#meMarker || !this.#destMarker) {
      this.#driveLine?.remove();
      this.#walkLine?.remove();
      this.#driveLine = this.#walkLine = null;
      return;
    }
    const me = this.#meMarker.getLatLng();
    const lot = chosen.getLatLng();
    const dest = this.#destMarker.getLatLng();
    if (!this.#driveLine) {
      this.#driveLine = L.polyline([me, lot], { color: '#1f5fd6', weight: 5, opacity: 0.8, interactive: false }).addTo(this.#map);
      this.#walkLine = L.polyline([lot, dest], { color: '#16191f', weight: 3, opacity: 0.7, dashArray: '2 8', interactive: false }).addTo(this.#map);
    } else {
      this.#driveLine.setLatLngs([me, lot]);
      this.#walkLine.setLatLngs([lot, dest]);
    }
  }

  #popupEl(marker) {
    const item = marker.lotItem;
    const el = document.createElement('div');
    const prob = item.freeProbability == null ? 'bez předpovědi' : formatPercent(item.freeProbability);
    el.innerHTML = `
      <p class="popup-title">${escapeHtml(item.name)}</p>
      <div class="popup-row"><span>Volno teď</span><b>${item.freeNow} / ${item.capacity}</b></div>
      <div class="popup-row"><span>Šance na místo</span><b>${prob}</b></div>
      <div class="popup-row"><span>Jízda</span><b>${formatMinutes(item.driveEtaMin)} · ${formatDistance(item.driveDistanceM)}</b></div>
      <div class="popup-row"><span>Pěšky do cíle</span><b>${formatMinutes(item.walkMin)} · ${formatDistance(item.walkDistanceM)}</b></div>`;
    if (this.#canChoose && !marker.isChosen) {
      const actions = document.createElement('div');
      actions.className = 'popup-actions';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn primary';
      btn.textContent = 'Jedu sem';
      btn.addEventListener('click', () => {
        this.#map.closePopup();
        this.handlers.onChoose?.(item.lotId);
      });
      actions.append(btn);
      el.append(actions);
    }
    return el;
  }
}
