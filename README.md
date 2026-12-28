# InsuGraph (webb)

Webbversion av InsuGraph — visar Nightscout-data (CGM, bolus, basal, aktivt insulin, kolhydrater) direkt i webbläsaren.

- Ingen server: sidan anropar Nightscouts API direkt från webbläsaren.
- Adress och åtkomsttoken (rollen `readable`) anges på sidan och sparas bara i den egna webbläsaren.
- Beräkningarna i `calc.js` är portade från iOS-appens `Calculations.swift`.
