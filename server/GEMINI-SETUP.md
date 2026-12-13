# Trip Desk • Gemini travel tools

1. Deploy this server following DEPLOY.md. Update the desktop from the matching source. There is no new migration. Keep the existing EMAIL_ENCRYPTION_KEY unchanged to preserve access to saved credentials. A first-time setup requires a server-side 32-byte encryption key encoded as base64.
2. Open Email Settings → Gemini AI. If a Gemini key is already saved, leave the key field empty. Choose a model that accepts text, images, PDFs and structured JSON. Turn on “Travel scanners and AI assistants” and press Save Settings. The email switch is independent. Test Gemini Connection checks text generation. Test the scanner separately with an authorized sample.
3. Customers or Travellers → AI Passport Scanner → choose a single passport data page (JPG, PNG or PDF, maximum 8 MB). The file goes to the office server and Google Gemini when you press Send. Use only with authorization. The scanner does not attach the file to a record. Choose file under Scanned Passport Copy is separate and stores a copy on the office server. Manual Fill from MRZ remains available.
4. For text, open AI Travel Assistant in Customers, Travellers, Inquiries, Quotations or Bookings. Paste one person's message in Urdu, Roman Urdu or English. Include dates with the year. Example message — Ali Khan, Lahore se Jeddah 15 March 2027, return 24 March 2027, 2 adults aur 1 child.
5. Compare suggestions with the original. Empty fields are selected by default. Existing values, including default passenger counts, require a tick to replace. Press Fill selected fields. Check spelling, dates, nationality, passport number and counts before normal Save. MRZ checks can flag discrepancies but cannot verify identity or document authenticity.
6. Select the inquiry for a quotation and the customer for a booking manually. Prices, payments, ledger entries and IDs cannot be entered by the assistant. Save is always manual. If Gemini is unavailable, continue with normal data entry.

## Verification

The web build and local PostgreSQL checks passed. The browser test used a simulated Gemini response with synthetic details for the customer scanner and inquiry form. No live Google credentials or real passports were used. The production server and Windows installer were not updated by this test.
