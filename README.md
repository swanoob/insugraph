# InsuGraph (webb)

Webbversion av InsuGraph — visar Nightscout-data (CGM, bolus, basal, aktivt insulin, kolhydrater) direkt i webbläsaren.

- Ingen server: sidan anropar Nightscouts API direkt från webbläsaren.
- Adress och åtkomsttoken (rollen `readable`) anges på sidan och sparas bara i den egna webbläsaren.
- Tre vyer: **Nu** (aktuellt värde + 30 min prognos), **Analys** (historik och statistik) och **Inställningar** (samma som i appen).
- Dexcom Share kan läggas till som extra källa; även de uppgifterna sparas bara i webbläsaren.
- Larm och påminnelser fungerar bara medan sidan är öppen.
- Beräkningarna i `calc.js` är portade från iOS-appens `Calculations.swift`.
