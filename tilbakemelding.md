# Plan: varsle brukeren ved venting på opptatt LLM-slot

## Mål

Når en forespørsel venter på at en ekstern LLM-slot skal bli ledig, skal brukeren
få ⌛-reaksjon og en melding med køposisjon. Meldingen skal oppdateres hvis
posisjonen endres. Når forespørselen starter, skal dagens ⌛-til-👀-flyt fortsette.

## Endringer

1. **La slot-vakten signalisere faktisk venting**
   - Utvid `ventTilLedig` med en valgfri callback for «slot opptatt».
   - Kall callbacken første gang en opptatt slot observeres, ikke ved hver poll.
   - Ikke kall den hvis sloten er ledig ved første sjekk, eller når slot-sjekken
     feiler og eksisterende fail-open-logikk lar forespørselen fortsette.

2. **Koble signalet til oppgaven først i køen**
   - La køens gate sende slot-vakten en callback som varsler ventende oppgave.
   - Når slot-vakten melder opptatt, kall køposisjonscallbacken for oppgaven
     foran i køen med posisjon `1`. Oppgaver bak skal fortsatt få posisjonene
     sine gjennom eksisterende kølogikk.
   - Behold FIFO-rekkefølge og at oppgaver med `hoppOverSlot` ikke venter på
     sloten.

3. **Bruk samme Slack-varsling for all køventing**
   - Samle reaksjon og kømelding i samme varslingsflyt, slik at både intern
     køventing og venting på ekstern slot gir samme beskjed.
   - Legg til ⌛ bare én gang per forespørsel. Opprett eller oppdater
     «Du er nummer X i køen» når callbacken mottas.
   - Behold eksisterende feillogging dersom Slack ikke kan oppdatere meldingen.

4. **Behold overgangen når jobben starter**
   - Vent på at eventuell kømelding er sendt før den byttes til
     `TEKST_PROSESSERER` i DM.
   - Når oppgaven starter, fjern ⌛ og legg til 👀 som i dagens flyt.
   - Ikke send kømelding eller ⌛ når sloten er ledig med én gang og oppgaven
     starter uten å vente.

## Tester

- **Slot-vakt:** callback kalles én gang ved gjentatte opptatt-svar, ikke når
  sloten er ledig med én gang, og ikke ved fail-open.
- **Kø:** første oppgave får posisjon `1` når slot-gaten melder venting; FIFO og
  oppdateringer av posisjonene bak fungerer fortsatt.
- **Slack:** ved opptatt slot får brukeren ⌛ og kømelding før sloten blir ledig.
  Når sloten blir ledig, fjernes ⌛ og kømeldingen går over til
  prosesseringsmelding. Bekreft også at umiddelbart ledig slot ikke gir falsk
  kømelding.
- Kjør typecheck og relevante tester for slot-vakt, kø og Slack-håndtering.

## Godkjenningskriterier

- En forespørsel som venter på ekstern slot får raskt ⌛ og køposisjon `1`.
- Køposisjonen oppdateres når køen endres.
- Brukeren får ikke købeskjed hvis forespørselen kan starte med én gang.
- Eksisterende FIFO-, `/synk`- og reaksjonsflyt fungerer fortsatt.
