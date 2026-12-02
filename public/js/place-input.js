// Pole pro zadání místa s našeptávačem adres (combobox podle WAI-ARIA).
// Ovládání: psaní → návrhy, šipky nahoru/dolů, Enter vybere, Esc zavře.
import { config } from './config.js';
import { searchPlaces } from './geocode.js';
import { escapeHtml } from './format.js';

export class PlaceInput {
  #input;
  #list;
  #results = [];
  #active = -1;
  #timer = null;
  #abort = null;
  #committedText = '';

  /**
   * @param {HTMLInputElement} input
   * @param {HTMLUListElement} list
   * @param {{onPick:(place:{label:string, lat:number, lon:number})=>void, onFocus?:()=>void}} handlers
   */
  constructor(input, list, handlers) {
    this.#input = input;
    this.#list = list;
    this.handlers = handlers;

    input.addEventListener('input', () => this.#onInput());
    input.addEventListener('keydown', (e) => this.#onKey(e));
    input.addEventListener('focus', () => {
      handlers.onFocus?.();
      input.select();
    });
    input.addEventListener('blur', () => {
      // Zpoždění, aby stihl proběhnout klik na návrh.
      setTimeout(() => {
        this.#close();
        // Neodeslaný rozepsaný text vrátíme na poslední vybrané místo.
        if (document.activeElement !== input) input.value = this.#committedText;
      }, 150);
    });
    list.addEventListener('mousedown', (e) => e.preventDefault()); // nezavírat při kliku
    list.addEventListener('click', (e) => {
      const li = e.target.closest('[data-index]');
      if (li) this.#pick(Number(li.dataset.index));
    });
  }

  /** Nastaví zobrazený text (např. po výběru v mapě). */
  setText(text) {
    this.#committedText = text;
    if (document.activeElement !== this.#input) this.#input.value = text;
  }

  // ---------------------------------------------------------------- interní

  #onInput() {
    clearTimeout(this.#timer);
    const q = this.#input.value.trim();
    if (q.length < config.searchMinChars) {
      this.#abort?.abort();
      this.#render([], q.length ? `Napiš aspoň ${config.searchMinChars} znaky…` : null);
      return;
    }
    this.#render([], 'Hledám…');
    this.#timer = setTimeout(() => this.#search(q), config.searchDebounceMs);
  }

  async #search(q) {
    this.#abort?.abort();
    this.#abort = new AbortController();
    try {
      const results = await searchPlaces(q, this.#abort.signal);
      if (this.#input.value.trim() !== q) return; // mezitím psal dál
      this.#render(results, results.length ? null : 'Nic jsem nenašel. Zkus jiný název, nebo vyber místo v mapě.');
    } catch (err) {
      if (err.name === 'AbortError') return;
      console.warn('[geocode]', err);
      this.#render([], 'Hledání adres teď nefunguje. Vyber místo kliknutím do mapy.');
    }
  }

  #render(results, message) {
    this.#results = results;
    this.#active = results.length ? 0 : -1;

    if (!results.length && !message) return this.#close();

    this.#list.innerHTML = results.length
      ? results
          .map(
            (r, i) => `<li role="option" id="${this.#list.id}-${i}" data-index="${i}" aria-selected="${i === 0}">
              <span class="sug-label">${escapeHtml(r.label)}</span>
              ${r.sub ? `<span class="sug-sub">${escapeHtml(r.sub)}</span>` : ''}
            </li>`,
          )
          .join('')
      : `<li class="sug-message" aria-disabled="true">${escapeHtml(message)}</li>`;

    this.#list.hidden = false;
    this.#input.setAttribute('aria-expanded', 'true');
    this.#updateActive();
  }

  #onKey(e) {
    const open = !this.#list.hidden && this.#results.length;
    switch (e.key) {
      case 'ArrowDown':
        if (!open) return;
        e.preventDefault();
        this.#active = (this.#active + 1) % this.#results.length;
        this.#updateActive();
        break;
      case 'ArrowUp':
        if (!open) return;
        e.preventDefault();
        this.#active = (this.#active - 1 + this.#results.length) % this.#results.length;
        this.#updateActive();
        break;
      case 'Enter':
        e.preventDefault();
        if (open && this.#active >= 0) this.#pick(this.#active);
        break;
      case 'Escape':
        this.#close();
        this.#input.value = this.#committedText;
        break;
      default:
        break;
    }
  }

  #updateActive() {
    [...this.#list.querySelectorAll('[role="option"]')].forEach((li, i) => {
      li.setAttribute('aria-selected', String(i === this.#active));
      if (i === this.#active) li.scrollIntoView({ block: 'nearest' });
    });
    if (this.#active >= 0) this.#input.setAttribute('aria-activedescendant', `${this.#list.id}-${this.#active}`);
    else this.#input.removeAttribute('aria-activedescendant');
  }

  #pick(index) {
    const place = this.#results[index];
    if (!place) return;
    this.#committedText = place.label;
    this.#input.value = place.label;
    this.#close();
    this.#input.blur();
    this.handlers.onPick(place);
  }

  #close() {
    this.#list.hidden = true;
    this.#list.replaceChildren();
    this.#input.setAttribute('aria-expanded', 'false');
    this.#input.removeAttribute('aria-activedescendant');
  }
}
