# Kontrakt rozhraní ParkData ↔ Kam zaparkovat

Společný kontrakt dvojice dvojic. Tento soubor je **stejný v obou repozitářích**
([parkdata](https://github.com/MalinekVojtech/parkdata) a [kam-zaparkovat](https://github.com/immortal-vit/kam-zaparkovat))
a mění se jen po dohodě všech čtyř.

| Aplikace | Kdo | Typ | Podrobná dokumentace |
|---|---|---|---|
| **ParkData (A)** | A1, A2 | REST API + webhooky | `openapi.yaml` (Swagger UI na `/docs`), `docs/webhooks.md` |
| **Kam zaparkovat (B)** | B1, B2 | WebSocket + příjem webhooků | `docs/websocket.md`, `docs/asyncapi.yaml` |

Data tečou oběma směry: B si z A čte parkoviště a předpovědi a hlásí do A příjezdy a odjezdy svých uživatelů. A posílá B webhookem každou změnu obsazenosti.

## Společná pravidla

- Všechny časy jsou v **UTC, ISO 8601 se `Z`** (`2026-12-01T08:15:00Z`). Místní čas (Europe/Prague) se používá jen uvnitř předpovědi (den v týdnu) a ve frontendu.
- `lotId` jsou slugy ze společného seedu: `palladium`, `quadrio`, `novy-smichov`, `hlavni-nadrazi`, `forum-karlin`, `ip-pavlova`, `dejvicka`.
- Chyby mají v obou projektech stejný formát:
  ```json
  { "error": { "code": "LOT_NOT_FOUND", "message": "Parkoviště 'xyz' neexistuje.", "details": {} } }
  ```
- Obě aplikace mají `GET /health` → `{ "status": "ok" }` (bez klíče a bez limitu).
- Sdílené hodnoty jsou jen v `.env` (nikdy v gitu):

  | ParkData (`.env`) | Kam zaparkovat (`.env`) | K čemu |
  |---|---|---|
  | `B_API_KEY` | `PARKDATA_API_KEY` | API klíč, kterým se B prokazuje (stejná hodnota) |
  | `WEBHOOK_SECRET` | `WEBHOOK_SECRET` | tajný klíč pro podpis webhooků (stejná hodnota) |
  | – | `PARKDATA_URL` | adresa A, např. `http://localhost:8000` |
  | – | `PUBLIC_URL` | adresa, na které A vidí B, např. `http://localhost:3000` |

## B → A (REST, hlavička `X-API-Key`)

| Endpoint | Účel |
|---|---|
| `GET /api/v1/lots?page=1&pageSize=100` | všechna parkoviště (při startu B a v náhradním pollingu) |
| `GET /api/v1/lots?near=50.08,14.42&radius=1500&sort=distance` | parkoviště v okolí cíle (filtr, řazení `distance\|free\|name`, stránkování) |
| `GET /api/v1/lots/{id}/forecast?at=2026-12-01T08:15:00Z` | předpověď na čas příjezdu řidiče (nejvýš 24 h dopředu) |
| `POST /api/v1/lots/{id}/events` | B hlásí příjezd / odjezd svého uživatele |
| `POST /api/v1/webhooks` | B se registruje k odběru změn |

Parkoviště v `GET /lots` (`{ items, page, pageSize, total, totalPages }`):
```json
{ "id": "palladium", "name": "OC Palladium", "lat": 50.0893, "lon": 14.429, "capacity": 200,
  "address": "náměstí Republiky 1078/1", "occupied": 187, "freeSpots": 13, "distanceM": 420 }
```

Předpověď:
```json
{ "lotId": "palladium", "at": "2026-12-01T08:15:00Z", "capacity": 200, "predictedOccupied": 190,
  "predictedFree": 10, "freeProbability": 0.93, "lowConfidence": false,
  "basis": { "currentOccupied": 187, "historicalAverage": 192.4, "minutesAhead": 15, "tauMinutes": 30 } }
```
`lowConfidence: true` = chybí historie, předpověď vychází jen z aktuálního stavu.

Událost od B:
```json
{ "eventId": "b-7f3a9c1e-...", "type": "arrival", "timestamp": "2026-12-01T08:14:02Z", "source": "kam-zaparkovat" }
```
- `type`: `arrival` (uživatel zaparkoval) nebo `departure` (odjel). Simulátor posílá navíc `snapshot`.
- **Stejné `eventId` A zpracuje jen jednou** a vrátí stejnou odpověď jako poprvé (200).
- Příjezd na plné parkoviště → `409 CAPACITY_EXCEEDED`, odjezd z prázdného → `409 INVALID_EVENT`.

Registrace: `POST /api/v1/webhooks` s `{ "url": "http://<B>/hooks/parkdata" }` → `201` (nový) / `200` (už existuje) `{ "id": "sub-12", "url": "...", "status": "active", "createdAt": "..." }`.
Před uložením A na adresu pošle podepsaný `ping`. Když neodpoví `2xx`, vrátí `422 WEBHOOK_UNREACHABLE`.

## A → B (webhook `POST /hooks/parkdata`)

Hlavičky:

| Hlavička | Obsah |
|---|---|
| `X-Signature` | `sha256=<hex HMAC-SHA256(WEBHOOK_SECRET, surové tělo požadavku)>` |
| `X-Event-Id` | unikátní id zprávy, **při opakování stejné** (`parkdata-<eventId události>`, u pingu `ping-<uuid>`) |

Změna obsazenosti:
```json
{ "event": "lot.occupancy_changed", "lotId": "palladium", "occupied": 187, "capacity": 200, "freeSpots": 13, "timestamp": "2026-12-01T08:14:05Z" }
```
Ping při registraci:
```json
{ "event": "ping", "subscriptionId": "sub-12", "timestamp": "2026-12-01T08:14:05Z" }
```

B musí: ověřit podpis ze **surového těla** (neplatný → `401`), zahodit zprávu se už zpracovaným `X-Event-Id` (ale odpovědět `200`), odpovědět rychle `200` a zpracovat zprávu až potom. Webhooky nemají zaručené pořadí, takže B starší zprávu (podle `timestamp`), než jakou už u parkoviště použil, ignoruje.

## Limity

- A pustí **60 požadavků za minutu na klíč**, pak vrací `429` s hlavičkou `Retry-After` (sekundy).
- B se drží pod 50 za minutu, předpovědi si 30 s pamatuje a na `429` čeká podle `Retry-After`.

## Když partner neběží

| Situace | Chování |
|---|---|
| A neběží | B to pozná přes `GET /health` (do 10 s) nebo při neúspěšném volání. Použije poslední známá data se `stale: true` a jejich stářím, řadí jen podle vzdálenosti a uživatel vidí varování `PARTNER_UNAVAILABLE` (po obnovení `PARTNER_RECOVERED`). |
| A neběží při startu B | B načtení parkovišť i registraci webhooku opakuje každých 5 s, dokud A nenaběhne. |
| Webhook z A do B neprojde | A opakuje po **1 s, 10 s, 1 min, 5 min**. Když selže i to, odběratele označí `inactive`. Historie je v `GET /api/v1/webhooks/{id}/deliveries`. |
| B 60 s nedostane webhook | B přepne na polling `GET /api/v1/lots` (každých 15 s) a znovu se registruje, čímž se `inactive` odběratel zase aktivuje. S prvním dalším webhookem se vrátí. |
| Událost z B do A neprojde | B ji uloží (přežije i restart) a opakuje se **stejným `eventId`** (1 s, 2 s, 4 s … max 60 s). Když ji A odmítne s `4xx` (např. `CAPACITY_EXCEEDED`), zahodí ji. |
| Duplicitní událost / webhook | Obě strany ji podle `eventId` / `X-Event-Id` ignorují. |

## Spuštění obou aplikací spolu

1. **A:** v `.env` nastav `B_API_KEY` a `WEBHOOK_SECRET`. Pak `python -m scripts.reset_data` a `uvicorn app.main:app --port 8000`.
2. **B:** v `.env` nastav `PARKDATA_URL=http://localhost:8000`, `PARKDATA_API_KEY` (= `B_API_KEY`), `WEBHOOK_SECRET` (stejný) a `PUBLIC_URL=http://localhost:3000`. Pak `npm run dev`.
3. Živý provoz: `python -m simulator.live --mode api --api-key <SIMULATOR_API_KEY>`. Zaplnění parkoviště: `--scenario fill --lot palladium`.

Na dvou počítačích musí být oba ve stejné síti a `PUBLIC_URL` je IP počítače s B (A se na ni musí dovolat kvůli webhookům).
