# WebSocket rozhraní – Kam zaparkovat

Endpoint: `ws://<host>:3000/ws`. Všechny zprávy jsou JSON s polem `type`, ostatní pole jsou na stejné úrovni. Časy jsou v UTC, ISO 8601 se `Z`.

> Strojově čitelná verze je v [`asyncapi.yaml`](asyncapi.yaml) (AsyncAPI 3.0, dá se otevřít ve [Studiu](https://studio.asyncapi.com)).
> Změny formátu domlouvají B1 a B2 spolu; validace na serveru je v `src/ws/protocol.ts`.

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

### Sekvence relace (diagram)

```mermaid
sequenceDiagram
    participant P as Prohlížeč (public/)
    participant B as Server B (/ws)
    participant A as ParkData (A)

    P->>B: připojení /ws?token=dev-token
    B-->>P: auth_ok {clientId}
    P->>B: subscribe {position, destination}
    B-->>P: state_changed {from: null, to: SEARCHING}
    B->>A: GET /lots?near=… + GET /lots/{id}/forecast?at=<čas příjezdu>
    B-->>P: recommendations {items, recommendedLotId, changedFrom, stale}
    loop každých 15 s
        P->>B: ping
        B-->>P: pong
    end
    P->>B: position_update {position}
    B-->>P: recommendations (max. 1× za 3 s)
    P->>B: choose {lotId}
    B-->>P: state_changed {SEARCHING → NAVIGATING, lotId}
    A-->>B: změna obsazenosti (polling / webhook)
    B-->>P: lot_update {lot}
    P->>B: parked
    B-->>P: state_changed {NAVIGATING → PARKED, lotId}
    B->>A: POST /lots/{id}/events {type: arrival}
```

### Zvolené parkoviště se zaplnilo

```mermaid
sequenceDiagram
    participant P as Prohlížeč
    participant B as Server B
    participant A as ParkData
    A-->>B: palladium freeSpots = 0
    B-->>P: lot_update {lot: {id: palladium, freeSpots: 0}}
    B-->>P: state_changed {NAVIGATING → SEARCHING, reason: LOT_FULL, lotId: palladium}
    B-->>P: recommendations {items[0] = náhrada}
    Note over P: oznámení „Palladium se zaplnilo, zkus …“ s tlačítkem „Jet na …“
```

### Výpadek ParkData

```mermaid
sequenceDiagram
    participant P as Prohlížeč
    participant B as Server B
    participant A as ParkData
    B-xA: GET /lots (503 / timeout)
    B-->>P: warning {PARTNER_UNAVAILABLE}
    B-->>P: recommendations {stale: true, dataAgeSeconds}
    Note over P: banner „ParkData nedostupné. Data jsou stará X min“, bez předpovědí
    B->>A: GET /lots (zase OK)
    B-->>P: warning {PARTNER_RECOVERED}
    B-->>P: recommendations {stale: false}
```

## Stavový automat (diagram)

```mermaid
stateDiagram-v2
    [*] --> SEARCHING: subscribe (from = null)
    SEARCHING --> SEARCHING: subscribe (nový cíl)
    SEARCHING --> NAVIGATING: choose
    NAVIGATING --> NAVIGATING: choose (jiné parkoviště)
    NAVIGATING --> SEARCHING: lot_full (reason LOT_FULL)
    NAVIGATING --> PARKED: parked
    SEARCHING --> CANCELLED: cancel
    NAVIGATING --> CANCELLED: cancel
    PARKED --> SEARCHING: subscribe (restart)
    CANCELLED --> SEARCHING: subscribe (restart)
```

| Stav (JSON) | V UI | Tlačítka ve frontendu |
|---|---|---|
| – (před `subscribe`) | průvodce „Kde jsi? / Kam jedeš?“ | – |
| `SEARCHING` | Hledá | Jedu sem, Zrušit hledání |
| `NAVIGATING` | Naviguje | Zaparkoval jsem, Navigovat, Simulovat jízdu, Zrušit |
| `PARKED` | Zaparkováno | Hledat znovu |
| `CANCELLED` | Zrušeno | Hledat znovu |

Které zprávy jsou kdy povolené:

| Zpráva | před subscribe | SEARCHING | NAVIGATING | PARKED | CANCELLED |
|---|:-:|:-:|:-:|:-:|:-:|
| `subscribe` | ✅ | ✅ | ❌ `INVALID_STATE` | ✅ | ✅ |
| `position_update` | ❌ `NOT_SUBSCRIBED` | ✅ | ✅ | ✅ (nic nepřepočítá) | ✅ (nic nepřepočítá) |
| `choose` | ❌ `NOT_SUBSCRIBED` | ✅ | ✅ | ❌ `INVALID_STATE` | ❌ `INVALID_STATE` |
| `parked` | ❌ `NOT_SUBSCRIBED` | ❌ `INVALID_STATE` | ✅ | ❌ `INVALID_STATE` | ❌ `INVALID_STATE` |
| `cancel` | ❌ `NOT_SUBSCRIBED` | ✅ | ✅ | ❌ `INVALID_STATE` | ❌ `INVALID_STATE` |

## Chování klienta (frontend v `public/`)

- **Připojení:** `ws://${location.host}/ws?token=dev-token` (token jde změnit parametrem stránky `?token=`).
  Zavření kódem `4001` = špatný token → klient se znovu nepřipojuje a ukáže chybu.
- **Heartbeat:** `ping` každých 15 s. Když do 10 s nepřijde `pong`, klient spojení zavře a připojí se znovu.
- **Znovupřipojení:** po 1, 2, 4, 8, 16 s, pak vždy po 30 s (+ náhodně 0–500 ms). Po `auth_ok` se počítadlo vynuluje.
- **Obnova relace:** server relaci po odpojení zahodí, takže klient po `auth_ok` pošle znovu `subscribe`
  s poslední polohou a cílem, a když byl ve stavu `NAVIGATING`, hned i `choose` se stejným `lotId`.
  Relace `PARKED` / `CANCELLED` se neobnovuje.
- **Změna cíle během jízdy:** `subscribe` v `NAVIGATING` server nepovolí, proto klient pošle `cancel` a po `state_changed → CANCELLED` hned `subscribe`.
- **`position_update`:** nejvýš 1× za sekundu (při GPS nebo simulaci jízdy); server stejně přepočítává max. 1× za 3 s.
- **Oznámení:** `changedFrom` ≠ `null` ve stavu `SEARCHING` → „Doporučení se změnilo“; `state_changed` s `reason: LOT_FULL` →
  „X se zaplnilo, zkus Y“ (Y = `items[0]` z následujících `recommendations`) s tlačítkem „Jet na Y“.
- **`stale: true`:** banner „ParkData nedostupné. Data jsou stará X min“ (z `dataAgeSeconds`, odpočítává se dál),
  parkoviště se ukazují bez předpovědi. `PARTNER_RECOVERED` banner skryje.
- **`error`:** krátké oznámení s českým nadpisem podle `code` a textem `message` ze serveru.

## Kódy zavření spojení

| Kód | Kdo | Kdy | Klient |
|---|---|---|---|
| `4001` | server | neplatný / chybějící token, `auth` nepřišel do 5 s | nepřipojuje se znovu |
| `4000` | server | 30 s od klienta nic nepřišlo | připojí se znovu |
| `4000` | klient | do 10 s nepřišel `pong` | připojí se znovu |
