/**
 * The numbers behind the automatic workflow (when to chase, how far ahead deadlines fall, how long a passport must stay valid).
 * They live in Settings so every agency can match its own way of working; the defaults below are what the system shipped with.
 * A blank, non-numeric or out-of-range value falls back to the default, so a typo in Settings can never break a booking.
 */
const settingsService = require('./settingsService');

const DEFS = {
  wf_first_contact_days:   { def: 1,   min: 0, max: 30,  label: 'Follow up a new lead after (days)' },
  wf_quotation_chase_days: { def: 2,   min: 0, max: 30,  label: 'Chase a sent quotation after (days)' },
  wf_documents_days:       { def: 3,   min: 0, max: 60,  label: 'Collect documents within (days of confirming)' },
  wf_visa_days:            { def: 30,  min: 1, max: 180, label: 'Visa submission deadline (days before departure)' },
  wf_ticketing_days:       { def: 21,  min: 1, max: 180, label: 'Tickets and hotels deadline (days before departure)' },
  wf_balance_days:         { def: 14,  min: 0, max: 180, label: 'Collect final balance (days before departure)' },
  wf_briefing_days:        { def: 3,   min: 0, max: 60,  label: 'Send vouchers and briefing (days before departure)' },
  wf_feedback_days:        { def: 7,   min: 0, max: 90,  label: 'Ask for feedback (days after return)' },
  wf_next_season_days:     { def: 300, min: 30, max: 720, label: 'Offer next season (days after return)' },
  wf_passport_months:      { def: 6,   min: 0, max: 24,  label: 'Passport must stay valid (months after return)' },
  wf_not_ready_alert_days: { def: 14,  min: 1, max: 90,  label: 'Warn about a booking that is not ready (days before departure)' }
};

function num(key) {
  const d = DEFS[key];
  const raw = Number.parseInt(settingsService.get(key, ''), 10);
  return Number.isFinite(raw) && raw >= d.min && raw <= d.max ? raw : d.def;
}

module.exports = { DEFS, num };
