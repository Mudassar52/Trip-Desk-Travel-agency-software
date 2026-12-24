const { makeCrudService } = require('./genericCrud');
const { makeMembershipService } = require('./membershipService');
const { getDb } = require('../../src/database/db');
const groupLink = require('./groupBookingLink');
const { normalizePackageRef } = require('./groupPackageRef');

const PACKAGE_FIELDS = [
  'package_name', 'package_type', 'departure_date', 'return_date', 'number_of_days',
  'visa_included', 'flight_included', 'hotel_included', 'transport_included',
  'food_included', 'ziyarat_included', 'makkah_hotel', 'madinah_hotel',
  'makkah_nights', 'madinah_nights', 'transport_details', 'package_cost',
  'selling_price', 'description', 'notes'
];

const GROUP_FIELDS = [
  'group_name', 'package_id', 'departure_date', 'return_date', 'total_seats', 'visa_status', 'notes'
];

function validatePackage(payload) {
  if (!payload.package_name || !payload.package_name.trim()) {
    throw new Error('Package name is required.');
  }
  if (payload.departure_date && payload.return_date && new Date(payload.return_date) < new Date(payload.departure_date)) {
    throw new Error('Return date cannot be before the departure date.');
  }
}

function validateGroup(payload) {
  if (!payload.group_name || !payload.group_name.trim()) {
    throw new Error('Group name is required.');
  }
  normalizePackageRef(payload, 'umrah_packages', 'Umrah');
  if (payload.total_seats === '' || payload.total_seats === null) payload.total_seats = 0;
  if (payload.total_seats !== undefined) {
    const seats = Number(payload.total_seats);
    if (!Number.isInteger(seats) || seats < 0) throw new Error('Total seats must be a whole number, 0 or more.');
    payload.total_seats = seats;
  }
  if (payload.departure_date && payload.return_date && new Date(payload.return_date) < new Date(payload.departure_date)) {
    throw new Error('Return date cannot be before the departure date.');
  }
}

const basePackages = makeCrudService('umrah_packages', PACKAGE_FIELDS, {
  validate: validatePackage,
  recordLabelField: 'package_name'
});

// Each row also says whether its central package has been set to Inactive, so the Groups form can stop offering it
// (a group that already uses it keeps showing its name).
const packages = {
  ...basePackages,
  list() {
    const inactive = new Set(getDb().prepare("SELECT legacy_mirror_id AS id FROM packages WHERE legacy_mirror_table = 'umrah_packages' AND status = 'Inactive'").all().map((r) => r.id));
    return basePackages.list().map((r) => ({ ...r, inactive: inactive.has(r.id) ? 1 : 0 }));
  }
};

const groupsCrud = makeCrudService('umrah_groups', GROUP_FIELDS, {
  validate: validateGroup,
  recordLabelField: 'group_name'
});

const basePassengers = makeMembershipService('umrah_group_passengers', 'group_id', 'umrah_groups', 'total_passengers', { seatAware: true });

// total_seats = 0 means "no seat limit set" (older groups), so only a real limit blocks adding.
const passengers = {
  ...basePassengers,
  add(groupId, customerId, notes) {
    const g = getDb().prepare('SELECT total_seats, total_passengers FROM umrah_groups WHERE id = ?').get(groupId);
    if (!g) throw new Error('Umrah group not found.');
    if ((g.total_seats || 0) > 0 && (g.total_passengers || 0) >= g.total_seats) {
      throw new Error('No seats left in this Umrah group.');
    }
    return basePassengers.add(groupId, customerId, notes);
  }
};

const groups = {
  ...groupsCrud,
  update(id,payload){
    groupLink.checkCapacity(getDb(),'Umrah',id,payload.total_seats);
    return groupsCrud.update(id,payload);
  },
  remove: (id) => {
    const linked = groupLink.bookingsInGroup(getDb(), 'Umrah', id);
    if (linked.length) throw new Error(`${linked.length} booking(s) (${linked.slice(0, 3).map((b) => b.booking_code).join(', ')}${linked.length > 3 ? ', ...' : ''}) are linked to this group. Move or delete them first.`);
    return groupsCrud.remove(id);
  }
};

module.exports = { packages, groups, passengers };
