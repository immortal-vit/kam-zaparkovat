# WebSocket rozhraní – Kam zaparkovat

Endpoint: `ws://<host>:3000/ws`. Všechny zprávy jsou JSON s polem `type`, ostatní pole jsou na stejné úrovni. Časy jsou v UTC, ISO 8601 se `Z`.

> Pozn.: tohle je první verze od B1. `asyncapi.yaml` a finální podobu dokumentace dělá B2 a změny formátu domlouvají B1 a B2 spolu.

## Autentizace

Jsou dvě možnosti:
- token v query: `ws://host/ws?token=dev-token`,
- nebo jako první zpráva: `{ "type": "auth", "token": "dev-token" }`.

Server odpoví `{ "type": "auth_ok", "clientId": "..." }`. Špatný token vrátí `error UNAUTHORIZED` a spojení se zavře kódem **4001**. Totéž se stane, když autentizace nepřijde do 5 s.

## Klient → server

| type | pole | kdy |
|---|---|---|
| `auth` | `token` | když token není v query |
| `subscribe` | `position {lat,lon}`, `destination {lat,lon}` | začátek hledání nebo změna cíle (nejde ve stavu NAVIGATING) |
| `position_update` | `position {lat,lon}` | průběžně během jízdy; přepočet se dělá max. jednou za 3 s |
| `choose` | `lotId` | „Jedu sem“ |
| `parked` | – | „Zaparkoval jsem“ |
| `cancel` | – | „Zrušit“ |
| `ping` | – | každých 15 s. Server zavře spojení kódem **4000**, když od klienta 30 s nic nepřijde |

## Server → klient

| type | pole |
|---|---|
| `auth_ok` | `clientId` |
| `recommendations` | `items[]`, `recommendedLotId`, `changedFrom` (předchozí doporučení, pokud se změnilo, jinak `null`), `stale`, `dataAgeSeconds` |
| `lot_update` | `lot {id, name, occupied, capacity, freeSpots}`; chodí jen pro parkoviště v okolí cíle (`SEARCH_RADIUS_M`) |
| `state_changed` | `from`, `to`, `reason` (`null` nebo `LOT_FULL`), případně `lotId` |
| `warning` | `code` (`PARTNER_UNAVAILABLE` / `PARTNER_RECOVERED`), `message` |
| `error` | `code`, `message`, `details` |
| `pong` | `ts` |

Položka v `items`:

```json
{
  "lotId": "slovansky-dum", "name": "Slovanský dům", "lat": 50.0857, "lon": 14.426, "capacity": 150,
  "freeSpotsNow": 35, "predictedFree": 33, "probabilityFree": 0.97, "lowConfidence": false,
  "driveDistanceM": 1649, "walkDistanceM": 227, "driveMin": 4, "walkMin": 3,
  "arrivalAt": "2026-12-01T08:14:00.000Z", "score": 0.912
}
```

`items[0]` je vždycky doporučené parkoviště. Když `stale: true`, předpovědi nejsou k dispozici: seznam je seřazený jen podle vzdálenosti k cíli a `dataAgeSeconds` udává stáří dat (frontend z toho zobrazí „Data jsou stará X min“).

## Chybové kódy

| code | význam |
|---|---|
| `UNAUTHORIZED` | chybí nebo je špatný token |
| `INVALID_JSON` | zpráva není JSON |
| `UNKNOWN_TYPE` | neznámé `type` |
| `VALIDATION_ERROR` | špatná data (`details` = seznam `{path, message}`) |
| `NOT_SUBSCRIBED` | akce bez předchozího `subscribe` |
| `INVALID_STATE` | akce v tomhle stavu nejde (`details.state`, `details.action`) |
| `LOT_NOT_FOUND` | `choose` s neznámým `lotId` |
| `INTERNAL_ERROR` | chyba serveru |

Po chybě spojení **nespadne**.

## Stavový automat relace

```
              choose                 parked
 SEARCHING ───────────► NAVIGATING ───────────► PARKED
   (HLEDÁ)   ◄───────────  (NAVIGUJE)            (ZAPARKOVÁNO)
      │      lot_full        │  choose (jiné parkoviště)
      │ cancel               │ cancel
      ▼                      ▼
              CANCELLED (ZRUŠENO)

 PARKED / CANCELLED ── subscribe ──► SEARCHING (nová relace)
```

Když se zvolené parkoviště zaplní, server pošle `state_changed {from: NAVIGATING, to: SEARCHING, reason: LOT_FULL, lotId}` a hned po něm nové `recommendations` (oznámení „Tvoje parkoviště se zaplnilo, zkus …“).

## Typická relace

```
→ (připojení ?token=dev-token)
← auth_ok
→ subscribe {position, destination}
← state_changed {from: null, to: SEARCHING}
← recommendations {items[...], recommendedLotId: "slovansky-dum"}
→ position_update ...            ← recommendations / lot_update ...
→ choose {lotId: "slovansky-dum"}
← state_changed {SEARCHING → NAVIGATING}
→ parked
← state_changed {NAVIGATING → PARKED}   (B zároveň pošle do ParkData událost arrival)
```
