import { bad } from './http.js';

export function text(v, max, { required = false, label = 'This field', min = 0 } = {}) {
  if (v === undefined || v === null) v = '';
  if (typeof v !== 'string') throw bad(`${label} must be text.`);
  const s = v.replace(/\r\n?/g, '\n').trim();
  if (required && !s) throw bad(`${label} is required.`);
  if (s.length < min) throw bad(`${label} is too short.`);
  if (s.length > max) throw bad(`${label} is too long (max ${max} characters).`);
  return s;
}

export function oneLine(v, max, opts) {
  return text(v, max, opts).replace(/\s+/g, ' ');
}

export function int(v, min, max, message) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < min || n > max) throw bad(message || `Enter a whole number from ${min} to ${max}.`);
  return n;
}

export function bool(v) {
  return v === true;
}

export function id(v, label = 'id') {
  if (typeof v !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(v)) throw bad(`Invalid ${label}.`);
  return v;
}

export function oneOf(v, list, message) {
  if (!list.includes(v)) throw bad(message || 'Invalid choice.');
  return v;
}

export function normEmail(v) {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  if (!s || s.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw bad('Enter a valid email address.');
  return s;
}
