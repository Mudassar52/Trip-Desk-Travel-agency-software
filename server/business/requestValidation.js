// Page limits apply at the authenticated boundary, including calls made without the desktop.
const fullExports = new Set(['customer360:bookings', 'supplier360:services']);
const uploadChannels = new Set(['documents:upload','passportAlerts:pickScan','settings:uploadImage','email:pickAttachments']);
function validateRequest(channel,args,uploads) {
  if (typeof channel !== 'string' || channel.length > 100 || !Array.isArray(args) || args.length > 24 ||
      !Array.isArray(uploads) || uploads.length > 20 || (uploads.length && !uploadChannels.has(channel))) return 'Invalid request.';
  for (const options of args) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) continue;
    const {page,pageSize} = options;
    if (page !== undefined && (!Number.isSafeInteger(page) || page < 1 || page > 1000000)) return 'Invalid page number.';
    if (pageSize === 0 && fullExports.has(channel)) continue;
    if (pageSize !== undefined && (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500)) return 'Invalid page size.';
  }
  for (const f of uploads) {
    if (!f || typeof f.name !== 'string' || !f.name.trim() || f.name.length > 255 ||
        /[\\/\x00-\x1F]/.test(f.name) || typeof f.data !== 'string' || f.data.length % 4 ||
        /[^A-Za-z0-9+/=]/.test(f.data) || f.data.indexOf('=') !== -1 && !/^[^=]*={1,2}$/.test(f.data)) return 'Invalid attachment.';
  }
  return null;
}
module.exports={validateRequest};
