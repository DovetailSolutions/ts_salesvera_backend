import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeWebsite } from "../../src/modules/company/company.website";

test("website typed without https is accepted and cleaned up", () => {
  assert.equal(normalizeWebsite("WWW.GOOGLE.COM"), "https://www.google.com");
  assert.equal(normalizeWebsite("google.com"), "https://google.com");
  assert.equal(normalizeWebsite("  www.dovetailsolutions.in  "), "https://www.dovetailsolutions.in");
  assert.equal(normalizeWebsite("Shop.Example.co.in/About-Us"), "https://shop.example.co.in/About-Us");
});

test("a scheme that is already there is kept", () => {
  assert.equal(normalizeWebsite("http://example.com"), "http://example.com");
  assert.equal(normalizeWebsite("HTTPS://Example.com/"), "https://example.com");
  assert.equal(normalizeWebsite("https://example.com/path?q=1#top"), "https://example.com/path?q=1#top");
});

test("empty stays empty", () => {
  assert.equal(normalizeWebsite(""), "");
  assert.equal(normalizeWebsite("   "), "");
  assert.equal(normalizeWebsite(undefined), "");
  assert.equal(normalizeWebsite(null), "");
});

test("things that are not a website are refused", () => {
  for (const bad of ["abc", "hello world", "www", "ftp://example.com", "mailto:a@b.com", "http://", "example", "exa mple.com", "1.2"]) {
    assert.equal(normalizeWebsite(bad), null, bad);
  }
});
