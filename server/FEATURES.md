# Trip Desk • Scanners, daily accounting and cloud backup

Deploy the included server first. The matching desktop source and built web assets are included. This update uses the existing database schema.

- Email Settings → Gemini AI → Travel scanners and AI assistants uses your saved Gemini key. Turn this on and save. Use a model that accepts images, PDF and structured output.
- Flights → New Flight → AI Ticket Scanner reads one flight leg. Select the relevant trip type first. For a return or multi-city itinerary scan the relevant leg in each section. Verify airports, local times, ticket number and PNR.
- Visa → New Visa Application → AI Visa Scanner reads the country, identifiers and printed dates. Choose the right applicant manually. Status and fees stay under staff control.
- Travellers → Add Traveller → select a customer → Bulk Passport Scanner. Select up to 20 files, one additional traveller per file. Use the lead card for the holder. Tick checked results, add them to the form and verify relationships before saving. The initial relationship for added members is Other.
- The scanner checks passport numbers against registered customers and travellers. Batch checks also flag repeated numbers and potential repeats of the holder. Keep the existing record when a person has already been added.
- Profit & Loss → AI Accounting Assistant. Select a date and show the report. Daily posted revenue less expenses follows the financial statements and excludes year-end transfers. The optional Gemini explanation receives only the date, currency and daily totals. Staff need Accounting and Financial Statements view permissions plus view_profit.
- Backup / Restore → Automatic cloud backup. See CLOUD-BACKUP.md for server settings and recovery. The schedule requires cloud configuration.
- Send documents to Google Gemini only when authorized. Review suggestions against originals. Each uploaded file is limited to 8 MB in JPG, PNG or PDF format. The AI tools never save records automatically.

