
# Kam zaparkovat

Doporučuje řidiči v reálném čase, kde zaparkovat poblíž cíle. Spojení s klientem běží přes WebSocket a data o parkovištích a předpovědi obsazenosti se berou z ParkData (projekt A, REST).

Kontrakt s druhou aplikací: [docs/kontrakt.md](docs/kontrakt.md)

## Spuštění

```bash
npm install
cp .env.example .env    # Windows: copy .env.example .env
npm run mock:parkdata   # mock ParkData na :4000 (když neběží skutečné A)
npm run dev             # server B na :3000 (WS na /ws, frontend na /)
npm test                # unit + integrační testy (proti mocku)
```

Přes Docker: `docker compose up --build`. Spustí B i mock.

### Proti skutečnému ParkData (A)

V `.env` nastav:

| Proměnná | Hodnota |
|---|---|
| `PARKDATA_URL` | adresa A, např. `http://localhost:8000` |
| `PARKDATA_API_KEY` | stejná hodnota jako `B_API_KEY` v `.env` u A |
| `WEBHOOK_SECRET` | stejná hodnota jako `WEBHOOK_SECRET` u A |
| `PUBLIC_URL` | adresa, na které A vidí B (`http://localhost:3000` na jednom počítači, jinak IP tohoto počítače) |

Pořadí spuštění je jedno. Když A ještě neběží, B registraci webhooku opakuje, dokud A nenaběhne.

## Struktura

```
src/
  ws/         WebSocket vrstva: spojení, auth, heartbeat, směrování zpráv (žádná logika)
  http/       POST /hooks/parkdata – příjem webhooků z A (podpis, deduplikace)
  services/   logika: geo (haversine), scoring (skóre + hystereze), session (stavový automat),
              recommender (výpočet doporučení), lotStore (poslední stav parkovišť),
              lotSync (registrace webhooku, náhradní polling), outbox (události B → A s opakováním)
  clients/    klient na REST API ParkData (timeout, cache předpovědí, limit požadavků, 429/Retry-After)
mock/         mock ParkData – chová se jako API od A2 (+ /mock/... ovládání pro testy a prezentaci)
public/       frontend (B2)
docs/         popis WebSocket zpráv (B2)
```

## Skóre

U každého parkoviště v okolí cíle (`SEARCH_RADIUS_M`, výchozí 1500 m) se spočítá:

1. **jízda:** haversine řidič → parkoviště, převedená na čas při průměrné rychlosti `CAR_SPEED_KMH` (25 km/h, městský provoz),
2. **čas příjezdu** = teď + doba jízdy. Na **přesně tenhle čas** se B ptá ParkData na předpověď (`GET /lots/{id}/forecast?at=`),
3. **chůze:** haversine parkoviště → cíl při `WALK_SPEED_KMH` (4,5 km/h).

```
skóre = wFree · P(volné místo) + wWalk · (1 − chůze/MAX_WALK_MIN) + wDrive · (1 − jízda/MAX_DRIVE_MIN)
```

Výchozí váhy jsou 0,6 / 0,25 / 0,15 a normalizují se na součet 1, takže skóre vychází 0–1. Pravděpodobnost volného místa má největší váhu, protože parkoviště, kde nezaparkuju, je k ničemu, i když je blízko. Parkoviště s pravděpodobností 0 se nenabízí.

**Hystereze:** doporučení se změní jen tehdy, když je nový kandidát o **víc než 15 %** lepší než to současné (`HYSTERESIS`). Jinak by při malých výkyvech předpovědi doporučení pořád přeskakovalo. Výjimka: když současné doporučení ze seznamu zmizí (zaplnilo se), vezme se hned nejlepší.

## Stavový automat

SEARCHING (HLEDÁ) → NAVIGATING (NAVIGUJE) → PARKED (ZAPARKOVÁNO). Ze SEARCHING i NAVIGATING jde přejít do CANCELLED (ZRUŠENO). Když se zvolené parkoviště zaplní, relace se vrátí NAVIGATING → SEARCHING a klient dostane náhradu. Nepovolený přechod vrátí `INVALID_STATE`. Podrobnosti jsou v [docs/websocket.md](docs/websocket.md).

## Napojení na ParkData

| Směr | Co | Jak |
|---|---|---|
| B → A | parkoviště | při startu `GET /api/v1/lots`, pak jen změny z webhooků |
| B → A | předpověď | `GET /api/v1/lots/{id}/forecast?at=<čas příjezdu>`, cache 30 s, zahodí se při změně obsazenosti |
| B → A | příjezd / odjezd | `POST /api/v1/lots/{id}/events` (`arrival` při `parked`, `departure` když řidič z PARKED pošle nový `subscribe`) |
| B → A | registrace | při startu `POST /api/v1/webhooks` s `PUBLIC_URL/hooks/parkdata`; opakuje se, dokud A nenaběhne |
| A → B | změna obsazenosti | `POST /hooks/parkdata`: ověří `X-Signature` (HMAC-SHA256 surového těla), zahodí duplicitní `X-Event-Id`, hned odpoví 200; starší zprávu (podle `timestamp`) než už použitou ignoruje |
| A → B | ping při registraci | odpoví 200 |

- **Limit požadavků:** A pustí 60 požadavků za minutu na klíč. B se drží pod 50 (`PARKDATA_MAX_RPM`) a na `429` čeká podle `Retry-After`. Když limit dojde, doporučení se spočítá z aktuálního stavu (`lowConfidence: true`).
- **Události B → A s opakováním:** každá dostane `eventId` (`b-<uuid>`) hned při vzniku. Když se nepodaří odeslat, uloží se do `data/outbox.json` a posílá se znovu se **stejným** `eventId` (1 s, 2 s, 4 s … max 60 s), takže ji A započítá jen jednou. Fronta přežije i restart B. Když událost A odmítne (např. `CAPACITY_EXCEEDED`), zahodí se.
- **Plné parkoviště** se nedoporučuje, i kdyby předpověď slibovala volno.

## Když partner neběží

| Situace | Co B udělá |
|---|---|
| A neběží | pozná to do 10 s (`GET /health`) nebo při prvním neúspěšném volání. Použije poslední data se `stale: true` a stářím, řadí jen podle vzdálenosti a klientům pošle `warning PARTNER_UNAVAILABLE`, po obnovení `PARTNER_RECOVERED` |
| 60 s nepřijde webhook | přepne na polling `GET /lots` každých 15 s a zkouší se znovu registrovat (A mohlo odběratele označit jako `inactive`). S prvním dalším webhookem se vrátí |
| A neběží při startu B | registraci a načtení parkovišť opakuje každých 5 s |
| událost do A neprojde | uloží ji a opakuje se stejným `eventId` |
| duplicitní webhook | podle `X-Event-Id` ho zahodí |

## Stav (B1)

- [x] WS server, auth, heartbeat, validace, skóre, hystereze, stavový automat
- [x] webhooky z A (podpis, deduplikace, ping, pořadí), registrace při startu s opakováním
- [x] náhradní polling po 60 s bez webhooku, výpadek A (stale + warning), 429 / vlastní limit
- [x] události B → A (příjezd, odjezd) s opakováním a stejným `eventId`, fronta v souboru
- [x] mock ParkData podle skutečného API od A2, integrační testy (normální běh i výpadek)
- [x] vyzkoušeno proti skutečnému ParkData (větev `a2-api`) včetně simulátoru A1 se scénářem `fill`
