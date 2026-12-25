const { makeCrudService } = require('./genericCrud');
const { makeMembershipService } = require('./membershipService');
const { getDb } = require('../../src/database/db');
const groupLink = require('./groupBookingLink');
const { normalizePackageRef } = require('./groupPackageRef');

const PACKAGE_FIELDS = [
  'package_name', 'departure_date', 'return_date', 'makkah_hotel', 'madinah_hotel',
  'package_cost', 'selling_price', 'description', 'notes'
];

const GROUP_FIELDS = [
  'group_name', 'package_id', 'departure_date', 'return_date', 'total_seats', 'visa_status', 'notes'
];

function validatePackage(payload) {
  if (!payload.package_name || !payload.package_name.trim()) {
    throw new Error('Package name is required.');
  }
  require('./validation').assertValidDate(payload.departure_date,'Departure date');
  require('./validation').assertValidDate(payload.return_date,'Return date');
  if (payload.departure_date && payload.return_date && new Date(payload.return_date) < new Date(payload.departure_date)) {
    throw new Error('Return date cannot be before the departure date.');
  }
}

function validateGroup(payload) {
  if (!payload.group_name || !payload.group_name.trim()) {
    throw new Error('Group name is required.');
  }
  normalizePackageRef(payload, 'hajj_packages', 'Hajj');
  if (payload.total_seats === '' || payload.total_seats === null) payload.total_seats = 0;
  if (payload.total_seats !== undefined) {
    const seats = Number(payload.total_seats);
    if (!Number.isInteger(seats) || seats < 0) throw new Error('Total seats must be a whole number, 0 or more.');
    payload.total_seats = seats;
  }
  require('./validation').assertValidDate(payload.departure_date,'Departure date');
  require('./validation').assertValidDate(payload.return_date,'Return date');
  if (payload.departure_date && payload.return_date && new Date(payload.return_date) < new Date(payload.departure_date)) {
    throw new Error('Return date cannot be before the departure date.');
  }
}

const basePackages = makeCrudService('hajj_packages', PACKAGE_FIELDS, {
  validate: validatePackage,
  recordLabelField: 'package_name'
});

// Each row also says whether its central package has been set to Inactive, so the Groups form can stop offering it
// (a group that already uses it keeps showing its name).
const packages = {
  ...basePackages,
  list() {
    const inactive = new Set(getDb().prepare("SELECT legacy_mirror_id AS id FROM packages WHERE legacy_mirror_table = 'hajj_packages' AND status = 'Inactive'").all().map((r) => r.id));
    return basePackages.list().map((r) => ({ ...r, inactive: inactive.has(r.id) ? 1 : 0 }));
  }
};

const groupsCrud = makeCrudService('hajj_groups', GROUP_FIELDS, {
  validate: validateGroup,
  recordLabelField: 'group_name'
});

const groups = {
  ...groupsCrud,
  update(id,payload){
    return getDb().transaction(()=>{
    getDb().prepare('SELECT id FROM hajj_groups WHERE id=? FOR UPDATE').get(id);
    groupLink.checkCapacity(getDb(),'Hajj',id,payload.total_seats);
    return groupsCrud.update(id,payload);
    })();
  },
  remove: (id) => {
    const linked = groupLink.bookingsInGroup(getDb(), 'Hajj', id);
    if (linked.length) throw new Error(`${linked.length} booking(s) (${linked.slice(0, 3).map((b) => b.booking_code).join(', ')}${linked.length > 3 ? ', ...' : ''}) are linked to this group. Move or delete them first.`);
    return groupsCrud.remove(id);
  }
};

const basePilgrims = makeMembershipService('hajj_group_pilgrims', 'group_id', 'hajj_groups', 'total_pilgrims', { seatAware: true });

// total_seats = 0 means "no seat limit set" (older groups), so only a real limit blocks adding.
const pilgrims = {
  ...basePilgrims,
  add(groupId, customerId, notes) {
    return getDb().transaction(()=>{
    const g = getDb().prepare('SELECT total_seats, total_pilgrims FROM hajj_groups WHERE id = ? FOR UPDATE').get(groupId);
    if (!g) throw new Error('Hajj group not found.');
    if ((g.total_seats || 0) > 0 && (g.total_pilgrims || 0) >= g.total_seats) {
      throw new Error('No seats left in this Hajj group.');
    }
    const result=basePilgrims.add(groupId, customerId, notes);
    require('./groupLinkService').syncVisaStatus('Hajj',groupId);
    return result;
    })();
  },
  remove(id,groupId){
    return getDb().transaction(()=>{
      const result=basePilgrims.remove(id,groupId);
      require('./groupLinkService').syncVisaStatus('Hajj',groupId);
      return result;
    })();
  }
};

module.exports = { packages, groups, pilgrims };
