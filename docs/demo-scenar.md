# Ukázka na prezentaci (asi 5 minut)

## Příprava

```bash
npm run mock:parkdata   # mock ParkData na :4000
npm run dev             # server B na :3000
```

Otevřít `http://localhost:3000/?demo=1`. Parametr `demo` zobrazí v mapě panel **Ukázka** s tlačítky,
která volají ovládání mocku (`POST :4000/mock/lots/<id>/fill`, `/mock/down`, `/mock/up`).
Totéž jde z terminálu:

```bash
curl -X POST localhost:4000/mock/lots/palladium/fill
curl -X POST localhost:4000/mock/down
curl -X POST localhost:4000/mock/up
```

Server B si data z ParkData obnovuje každých 15 s (`PARKDATA_POLL_MS`), takže změna se projeví do 15 s.
Pro rychlejší ukázku jde spustit `PARKDATA_POLL_MS=3000 npm run dev`.

## Průběh

| # | Akce | Co ukazujeme |
|---|---|---|
| 1 | Do „Odkud jedeš?“ napsat adresu (nebo klik do mapy / GPS), do „Kam jedeš?“ třeba *Náměstí Republiky* | připojení, `subscribe`, seřazená doporučení, barvy značek podle pravděpodobnosti volného místa |
| 2 | Vysvětlit kartu „Doporučuji“ | skóre = šance na místo + chůze + jízda, hystereze (B1) |
| 3 | „Jedu sem“, pak „Simulovat jízdu“ | `SEARCHING → NAVIGATING`, `position_update`, trasa v mapě |
| 4 | Ukázka → „Zaplnit parkoviště“ | `lot_update`, `state_changed LOT_FULL`, oznámení s náhradou a tlačítkem „Jet na …“ |
| 5 | „Jet na …“, dojet, „Zaparkoval jsem“ | `NAVIGATING → PARKED`, B pošle do ParkData `arrival` |
| 6 | Ukázka → „Vypnout ParkData“ | `PARTNER_UNAVAILABLE`, banner „Data jsou stará X min“, řazení jen podle vzdálenosti |
| 7 | Ukázka → „Zapnout ParkData“ | `PARTNER_RECOVERED`, banner zmizí, předpovědi zpět |
| 8 | Zastavit a znovu spustit `npm run dev` | stav „Znovu za X s“, znovupřipojení a obnova relace (i rozjeté navigace) |
| 9 | Otevřít `/?token=spatny` | srozumitelná chyba autentizace, žádné zbytečné opakování |
| 10 | Zúžit okno / otevřít na mobilu | responzivita: panel vysouvaný zespodu |

## Když něco nejde

- Bez internetu se nenačtou dlaždice mapy (OpenStreetMap) ani hledání adres – místa jde vybírat klikem do mapy.
- `public/debug.html` je ladicí stránka B1, která vypisuje syrové zprávy – hodí se, když je potřeba ukázat JSON.
