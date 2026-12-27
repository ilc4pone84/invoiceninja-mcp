# invoiceninja-mcp

MCP-Server für Invoice Ninja v5 auf olav. Claude liest Kunden, Projekte, Rechnungen, Angebote, Zahlungen, Ausgaben, Aufgaben und Zeiten, legt Entwürfe an, auch aus offenen Zeiten, pflegt Projekte und erfasst Zeiten. Betrieb, Zugang und Entscheidung stehen im Repo `homeserver-linux`: `docs/dienste/invoiceninja-mcp.md`, ADR 0007.

## Grenzen

| Darf | Darf nicht |
|---|---|
| alles lesen außer PDFs und Dokumenten | löschen (außer einzelnen Zeiteinträgen), archivieren |
| Rechnungs- und Angebotsentwürfe anlegen und ändern, solange Entwurf | per Mail versenden, als versendet oder bezahlt markieren |
| Ausgaben erfassen, Kunden anlegen, Projekte anlegen und ändern | Nicht-Entwürfe ändern, verknüpfte Aufgaben oder Ausgaben von einem Rechnungsentwurf lösen, Zahlungen anlegen |
| Zeiten in einer neuen oder vorhandenen Aufgabe nachtragen, einzelne Zeiteinträge korrigieren und entfernen, einen Timer starten und stoppen | Aufgaben mit verknüpfter Rechnung ändern, auch bei Entwurf oder Storno |

Durchgesetzt an zwei Stellen, beide in diesem Server: Es gibt keine solchen Werkzeuge. Der API-Client lässt nur eine feste Liste von Methoden und Pfaden zu, ohne Query-Parameter beim Schreiben ([src/ninja.ts](src/ninja.ts)). Invoice Ninja selbst kennt kein eigenes Löschrecht, der Benutzer `mcp` ist dort also nicht gesperrt.

Jeder Entwurf, jede Ausgabe, jeder Kunde und jedes angelegte Projekt trägt `Angelegt von Claude über MCP` in den privaten Notizen. Aufgaben tragen keine Markierung, sie gehören in Invoice Ninja dem Benutzer `mcp`. Jeder bestätigte Schreibzugriff schickt eine ntfy-Meldung, ohne Kundennamen. Bleibt unklar, ob Invoice Ninja gespeichert hat, kommt keine.

## Werkzeuge

Lesen: `verbindung_pruefen`, `kunden_suchen`, `kunde_anzeigen`, `rechnungen_auflisten`, `rechnung_anzeigen`, `angebote_auflisten`, `angebot_anzeigen`, `zahlungen_auflisten`, `ausgaben_auflisten`, `stammdaten_auflisten`, `auswertung`, `projekte_auflisten`, `projekt_anzeigen`, `aufgaben_auflisten`, `aufgabe_anzeigen`, `stunden_auswerten`, `abrechnung_vorschau`.

Schreiben: `rechnung_aus_zeiten_anlegen`, `rechnung_entwurf_anlegen`, `rechnung_entwurf_aendern`, `angebot_entwurf_anlegen`, `angebot_entwurf_aendern`, `ausgabe_anlegen`, `kunde_anlegen`, `projekt_anlegen`, `projekt_aendern`, `zeit_nachtragen`, `zeit_korrigieren`, `zeit_entfernen`, `timer_starten`, `timer_stoppen`.

`abrechnung_vorschau` und `rechnung_aus_zeiten_anlegen` rechnen Projekte nach Aufwand ab, eine Position je Aufgabe mit Stunden (auf zwei Stellen gerundet) und Satz von Aufgabe oder Projekt. Aufgaben mit laufendem Timer, Zeiten nach dem Stichtag `bis`, ohne Beschreibung, Satz oder abrechenbare Zeit bleiben offen, die Vorschau nennt den Grund. Beim Anlegen prüft der Server alles neu und legt nichts an, wenn eine genannte Aufgabe nicht passt. Aufgaben stornierter, rückgängig gemachter oder gelöschter Rechnungen stehen getrennt und lassen sich ausdrücklich neu abrechnen. Wer danach das Storno aufhebt oder die gelöschte Rechnung wiederherstellt, hat die Zeit auf zwei Rechnungen, das prüft weder Invoice Ninja noch dieser Server.

`rechnung_entwurf_aendern` ersetzt mit `positionen` alle Positionen. Hängen Aufgaben oder Ausgaben am Entwurf, muss jede verknüpfte Position mit ihrer `aufgabe_id` oder `ausgabe_id` aus `rechnung_anzeigen` genau einmal wieder dabei sein, sonst wird nichts geändert. Mehrere Positionen mit derselben ID ordnet der Server nach ihrer Reihenfolge zu, jede davon braucht eine `menge` und alle Angaben, in denen sie sich bisher unterscheiden (`produkt`, `rabatt`, `steuer_name`, `steuer_satz`). Den Leistungszeitraum (`custom_value1` der Rechnung) nehmen `rechnung_entwurf_anlegen` und `rechnung_entwurf_aendern` als `leistungszeitraum`.

`zeit_nachtragen` bucht auf eine vorhandene Aufgabe (`aufgabe_id`) oder legt eine neue an (`projekt_id` und `beschreibung`). Eine vorhandene Aufgabe braucht ein Projekt. Das Werkzeug nimmt Ortszeit in `TIMEZONE` ohne Versatz (`2026-12-22T09:00`) und lehnt Uhrzeiten ab, die es wegen der Zeitumstellung nicht oder doppelt gibt. Belegt eine andere aktive Aufgabe dieselbe Zeit, wird trotzdem gebucht, und das Ergebnis weist darauf hin. Das gilt auch für neue Zeiten beim Korrigieren. Lassen sich die anderen Aufgaben nicht laden, wird nichts nachgetragen, aber trotzdem korrigiert, und das Ergebnis nennt die fehlende Prüfung.

`zeit_korrigieren` und `zeit_entfernen` ändern genau einen Eintrag. Sie finden ihn über `aufgabe_id` und den bisherigen Beginn, so wie `aufgabe_anzeigen` ihn ausgibt (`2026-12-22T09:00:27+01:00`), ohne Versatz gilt Ortszeit. Passt kein Eintrag genau, nennt der Fehler alle Einträge der Aufgabe. Das Entfernen gibt den vollständigen Eintrag zurück. Wieder eintragen lässt er sich mit `zeit_nachtragen`, bei einer Aufgabe ohne Projekt oder einer Zeit in der doppelten Stunde im Oktober nur in der Weboberfläche. Ein laufender Eintrag bekommt hier kein Ende und lässt sich erst nach `timer_stoppen` entfernen.

`timer_starten` nimmt dieselben Angaben wie `zeit_nachtragen`, ohne Beginn und Ende. Es läuft höchstens ein Timer: Läuft in einer aktiven Aufgabe schon einer, auch aus der Weboberfläche, nennt der Fehler Aufgabe und Startzeit. Sind Zeiten einer aktiven Aufgabe unlesbar oder gibt es mehr als 5000 aktive Aufgaben, startet keiner, weil schon einer laufen könnte.

`timer_stoppen` beendet den laufenden Timer jetzt oder zur angegebenen Ortszeit `ende`. Ab 10 Stunden ist `ende` Pflicht, damit ein vergessener Timer nicht in der Abrechnung landet. Beginnt in derselben Aufgabe vor dem Ende schon ein anderer Eintrag, nennt der Fehler dessen Beginn als spätestes `ende`. Laufen mehrere oder ist die Suche unvollständig, braucht es `aufgabe_id`. Auf Überschneidungen weist das Ergebnis hin wie beim Nachtragen. Lassen sich die Aufgaben nicht laden, stoppt es nur mit `aufgabe_id`, und das Ergebnis nennt die fehlende Prüfung.

Jedes Projekt braucht eine Abrechnungsart, `Time & Material` oder `Festpreis`. Sie steht in `custom_value1` des Projekts. In Invoice Ninja gehört dazu einmalig das erste eigene Feld für Projekte: Name `Abrechnungsart`, Typ Auswahlliste, Werte `Time & Material,Festpreis`.

Beträge in `stunden_auswerten` sind berechnet (Stunden mal Satz von Aufgabe oder Projekt) und nicht aus der Rechnung gelesen. Hat beides keinen Satz, gilt in Invoice Ninja der Standardsatz, den der Server nicht kennt. Die Ausgabe weist diese Stunden getrennt aus. Stunden aus Festpreisprojekten stehen unter `festpreis` und nicht unter `offen`.

## Anmeldung

Der Server steht hinter Cloudflare Access mit Managed OAuth. Er prüft das Access-JWT (`Cf-Access-Jwt-Assertion`) ein zweites Mal gegen Team-Domain, AUD und `ALLOWED_EMAILS`. Transport: Streamable HTTP unter `/mcp`, zustandslos. `/health` ist ohne Anmeldung erreichbar.

## Konfiguration

| Variable | Pflicht | Bedeutung |
|---|---|---|
| `INVOICENINJA_URL` | ja | z. B. `http://invoiceninja-web` |
| `INVOICENINJA_API_TOKEN` | ja | Token des Benutzers `mcp` |
| `INVOICENINJA_HOST` | nein | Host-Kopfzeile, z. B. `rechnung.jonas-kuhlmann.de` |
| `CF_ACCESS_TEAM_DOMAIN` | ja | `https://<team>.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | ja | AUD der Access-App |
| `ALLOWED_EMAILS` | ja | durch Komma getrennt |
| `TIMEZONE` | nein | Zeitzone, die über den Tag eines Zeiteintrags entscheidet und in der Zeiten ohne Versatz gelten, Standard `Europe/Berlin` |
| `NTFY_TOPIC` | nein | Thema auf ntfy.sh, ohne fällt die Meldung weg |
| `AUTH_MODE` | nein | `cloudflare_access` (Standard) oder `none`, das nur mit `ALLOW_INSECURE_NO_AUTH=1` startet und nur für lokale Tests gedacht ist |

## Entwicklung

```bash
npm ci
npm run typecheck && npm test
docker build -t invoiceninja-mcp:dev .
```

## Lieferkette

`main` baut nach grüner CI ein Image nach `ghcr.io/ilc4pone84/invoiceninja-mcp:main` und signiert es keyless mit cosign. olav rollt nur Images aus, deren Signatur von `.github/workflows/docker-image.yml@refs/heads/main` stammt.

Die API-Aufrufe orientieren sich an [ambaloo/invoiceninja-mcp](https://github.com/ambaloo/invoiceninja-mcp) (MIT), der Code ist neu geschrieben. Filter nach den Quellen von Invoice Ninja (`app/Filters/*`).
