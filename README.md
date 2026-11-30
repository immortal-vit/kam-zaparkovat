# Kam zaparkovat

Doporučuje řidiči v reálném čase, kde zaparkovat poblíž cíle. Spojení s klientem běží přes WebSocket a data o parkovištích a předpovědi obsazenosti se berou z ParkData (projekt A, REST).

## Spuštění

```bash
npm install
npm run mock:parkdata   # mock ParkData na :4000 (dokud neběží skutečné A)
npm run dev             # server B na :3000 (WS na /ws, testovací stránka na /)
npm test                # unit + integrační testy (proti mocku)
```

Přes Docker: `docker compose up --build`. Spustí B i mock.

Konfigurace jde přes proměnné prostředí, viz `.env.example`. Proti skutečnému A stačí nastavit `PARKDATA_URL` a `PARKDATA_API_KEY`.

## Struktura

```
src/
  ws/         WebSocket vrstva: spojení, auth, heartbeat, směrování zpráv (žádná logika)
  services/   logika: geo (haversine), scoring (skóre + hystereze), session (stavový automat),
              recommender (výpočet doporučení), lotStore (cache posledních dat z A)
  clients/    klient na REST API ParkData (timeout, cache předpovědí, 429/Retry-After)
mock/         mock ParkData podle kontraktu (+ /mock/... ovládání pro testy)
public/       frontend (zatím ladicí stránka, nahradí ji B2)
docs/         websocket.md – popis zpráv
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

## Když ParkData neběží

B použije poslední známá data (`stale: true` + stáří), řadí jen podle vzdálenosti a klientům pošle `warning PARTNER_UNAVAILABLE`. Po obnovení pošle `PARTNER_RECOVERED`. Data z A se obnovují pollingem každých `PARKDATA_POLL_MS`.

## Stav (B1)

- [x] do 1. 12.: WS server, auth, heartbeat, validace, skóre, hystereze, automat, mock ParkData, testy
- [ ] do 4. 12.: webhooky z A (`POST /hooks/parkdata`, HMAC, dedup `X-Event-Id`, ping), registrace při startu, opakování událostí B → A se stejným `eventId`, přepnutí na polling po 60 s bez webhooku
