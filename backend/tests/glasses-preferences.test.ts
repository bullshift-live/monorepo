import { strict as assert } from "node:assert";
import { test } from "node:test";
import { applyPreferences, parsePreferences, publicPreferences, telegramAlertEligible } from "../src/notifications/glasses-preferences.service";

const initial = { enabled:true, gmailEnabled:true, telegramEnabled:true, telegramChatIds:null,
  gmailFilter:"primary" as const, gmailLabelIds:[], gmailAlertsSince:0, telegramAlertsSince:0 };

test("mute and unmute silence accumulated arrivals while retaining each provider selection", () => {
  const filtered = applyPreferences(initial, {telegramChatIds:["42"]}, 10);
  assert.equal(telegramAlertEligible(filtered,"1",new Date(11)), false);
  assert.equal(telegramAlertEligible(filtered,"42",new Date(11)), true);
  const muted = applyPreferences(filtered,{enabled:false},20);
  assert.equal(telegramAlertEligible(muted,"42",new Date(30)),false);
  const unmuted = applyPreferences(muted,{enabled:true},40);
  assert.equal(telegramAlertEligible(unmuted,"42",new Date(30)),false);
  assert.equal(telegramAlertEligible(unmuted,"42",new Date(41)),true);
  assert.equal(unmuted.gmailAlertsSince,40);
  assert.deepEqual(publicPreferences(unmuted).telegramChatIds,["42"]);
});

test("idempotent updates and Gmail-only changes preserve Telegram delivery window", () => {
  const value = applyPreferences(initial, parsePreferences({telegramChatIds:["2","1","1"]}),100);
  const updated = applyPreferences(value, parsePreferences({telegramChatIds:["1","2"],gmailEnabled:false}),200);
  assert.equal(updated.telegramAlertsSince,100);
  assert.equal(updated.gmailAlertsSince,200);
});

test("device access allows only the master switch and invalid partial updates fail", () => {
  assert.deepEqual(parsePreferences({enabled:false},true),{enabled:false});
  assert.throws(() => parsePreferences({gmailEnabled:false},true));
  for (const input of [{enabled:"false"}, {gmailLabelIds:[3]}, {gmailFilter:"inbox"}, {}, {unknown:3}]) {
    assert.throws(() => parsePreferences(input));
  }
  assert.deepEqual(parsePreferences({telegramChatIds:null}),{telegramChatIds:null});
  assert.deepEqual(parsePreferences({telegramChatIds:[]}),{telegramChatIds:[]});
});
