import assert from 'node:assert/strict';
import test from 'node:test';
import { createSearch, words } from '../public/js/search.js';

const products = [
  ['Nilgiris Butter murukku 150g', 'Nilgiris', 'Snacks', '100201'],
  ['NILGIRIS SONA MASOORI RAW RICE 1KG', 'Nilgiris', 'Rice', '100310'],
  ['NILGIRIS SONA MASOORI RAW RICE 5 KG', 'Nilgiris', 'Rice', '100311'],
  ['NILGIRIS RICE JEERA SAMBA PP 1kg', 'Nilgiris', 'Rice', '100312'],
  ['Nilgiris Soft Ghee Mysore Pak 250gm', 'Nilgiris', 'Sweets', '100400'],
  ['SUPERYOU Chocolate WAFER BAR 40g', 'SuperYou', 'Wafer bars', '200100'],
  ['The Lover Glow Bodywash 250ml', 'The Lover', 'Bodywash', '300100'],
].map(([name, brand, category, sap_sku]) => ({ name, brand, category, sap_sku, sku: '' }));
const search = createSearch(products);
const names = (typed) => search(typed).map((p) => p.name);

test('sizes are read the same however they’re written', () => {
  assert.deepEqual(words('Rice 1 KG, 150GM (0.5 kg) A.B.'), ['rice', '1kg', '150g', '0.5kg', 'a', 'b']);
});

test('search looks in every field, with words in any order', () => {
  assert.deepEqual(names('1 kg sona rice'), ['NILGIRIS SONA MASOORI RAW RICE 1KG']);
  assert.deepEqual(names('nilgiris sweets'), ['Nilgiris Soft Ghee Mysore Pak 250gm']);
  assert.deepEqual(names('3003'), []);
  assert.deepEqual(names('10031').length, 3);
  assert.deepEqual(names('superyou'), ['SUPERYOU Chocolate WAFER BAR 40g']);
  assert.equal(names('').length, products.length);
});

test('unfinished, misspelt, joined and split words still find the product', () => {
  const cases = {
    'choc waf': 'Chocolate', choclate: 'Chocolate', chocoalte: 'Chocolate', muruku: 'murukku', murku: 'murukku', 'jira samba': 'JEERA',
    mysorepak: 'Mysore Pak', 'body wash': 'Bodywash', 'supr you': 'SUPERYOU', 'masuri 5kg': 'MASOORI RAW RICE 5 KG', nilgris: 'NILGIRIS',
  };
  for (const [typed, expected] of Object.entries(cases)) assert.ok(names(typed)[0]?.toLowerCase().includes(expected.toLowerCase()), `${typed}: ${names(typed)}`);
});

test('mistakes are only allowed for when nothing fits as typed, and never in numbers', () => {
  assert.deepEqual(names('rice').length, 3);
  assert.ok(names('5kg rice').every((name) => name.includes('5 KG')));
  assert.deepEqual(names('7kg'), []);
  assert.deepEqual(names('xyzzy'), []);
  assert.deepEqual(names('zzz'), []);
});
