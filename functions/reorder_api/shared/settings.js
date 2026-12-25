'use strict';

const { OwnError } = require('./errors');

// The API hosts listed at https://www.zoho.com/inventory/api/v1/introduction/. The access token is only sent to one of these.
const HOSTS = ['com', 'eu', 'in', 'com.au', 'jp', 'ca', 'com.cn', 'sa'].map((end) => `https://www.zohoapis.${end}`);
const STOCK_FIELDS = ['actual_available_stock', 'available_stock', 'stock_on_hand'];

function readSettings(env) {
  const need = (name, pattern, fallback = '') => {
    const value = String(env[name] || fallback).trim();
    if (!pattern.test(value)) throw new OwnError(`${name} is missing or not valid`);
    return value;
  };
  const oneOf = (name, values) => {
    const value = need(name, /./, values[0]);
    if (!values.includes(value)) throw new OwnError(`${name} must be one of: ${values.join(', ')}`);
    return value;
  };
  const days = (name) => {
    const value = Number(need(name, /^\d{1,3}$/, '30'));
    if (value < 1) throw new OwnError(`${name} must be 1 or more`);
    return value;
  };
  const connection = need('INVENTORY_CONNECTION', /^(?!replace-me$)[\w-]{1,100}$/);
  const apiUrl = need('INVENTORY_API_URL', /^https?:\/\/[^?#\s]+$/).replace(/\/+$/, '');
  // "none" is for tests with a stand-in for Zoho Inventory. Then there is no token that could go to a wrong address.
  if (connection !== 'none' && !HOSTS.includes(apiUrl)) throw new OwnError('INVENTORY_API_URL is not a Zoho API address');
  if (connection === 'none' && HOSTS.includes(apiUrl)) throw new OwnError('INVENTORY_CONNECTION is missing');
  const timeZone = need('BUSINESS_TIME_ZONE', /^[A-Za-z0-9_+/-]+$/);
  try { new Intl.DateTimeFormat('en', { timeZone }); } catch { throw new OwnError('BUSINESS_TIME_ZONE is not a known time zone'); }
  return {
    apiUrl, connection, timeZone,
    organizationId: need('INVENTORY_ORGANIZATION_ID', /^\d{1,30}$/),
    stockField: oneOf('STOCK_FIELD', STOCK_FIELDS),
    salesFrom: oneOf('SALES_FROM', ['salesorders', 'invoices']),
    salesDays: days('SALES_DAYS'),
    coverDays: days('COVER_DAYS'),
    // Without a setting nothing is written to Zoho Inventory. A typing mistake stops the function.
    createOrders: oneOf('CREATE_ORDERS', ['off', 'draft']) === 'draft'
  };
}

module.exports = { readSettings };
