/**
 * Site authorization is pure domain logic. These tests pin the shapes a person
 * can type into the Settings drawer (uppercase, ports, leading dots, wildcards,
 * full URLs) and the "a rule covers its whole subtree, never a lookalike"
 * guarantee the AI gate depends on.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'

const {
  buildSiteInventory,
  cookieGroupDomain,
  hostOfUrl,
  isDomainBlocked,
  matchBlockedRule,
  normalizeBlockedDomains,
  normalizeDomain,
} = await import('../lib/site-policy.js')

test('normalizeDomain lowercases, drops ports, leading dots and wildcards', () => {
  assert.equal(normalizeDomain('  Example.COM:443 '), 'example.com')
  assert.equal(normalizeDomain('.Discord.com.'), 'discord.com')
  assert.equal(normalizeDomain('*.Discord.com'), 'discord.com')
  assert.equal(normalizeDomain('https://Sub.Example.com:8443/path?x=1'), 'sub.example.com')
  assert.equal(normalizeDomain('[::1]:8080'), '::1')
  assert.equal(normalizeDomain('http://'), '')
  assert.equal(normalizeDomain('bad domain.com'), '')
  assert.equal(normalizeDomain(''), '')
})

test('hostOfUrl extracts the host from URLs and bare hosts, and ignores opaque schemes', () => {
  assert.equal(hostOfUrl('https://Discord.com:443/channels/1?x=2'), 'discord.com')
  assert.equal(hostOfUrl('//cdn.Example.com/a.js'), 'cdn.example.com')
  assert.equal(hostOfUrl('sub.example.com:8080/path'), 'sub.example.com')
  assert.equal(hostOfUrl('Example.com'), 'example.com')
  assert.equal(hostOfUrl('about:blank'), '')
  assert.equal(hostOfUrl('data:text/html,hi'), '')
  assert.equal(hostOfUrl('blob:https://example.com/id'), '')
  assert.equal(hostOfUrl(''), '')
})

test('a blocked rule covers the exact domain and every subdomain, never a lookalike', () => {
  const rules = ['Discord.com']
  assert.equal(matchBlockedRule('https://discord.com/channels/1', rules), 'discord.com')
  assert.equal(matchBlockedRule('https://a.b.discord.com/login', rules), 'discord.com')
  assert.equal(matchBlockedRule('https://discord.com:8443/x', rules), 'discord.com')
  assert.equal(matchBlockedRule('https://notdiscord.com/', rules), undefined)
  assert.equal(matchBlockedRule('https://discord.com.evil.test/', rules), undefined)
  assert.equal(isDomainBlocked('https://discord.com/', rules), true)
  assert.equal(isDomainBlocked('https://example.com/', rules), false)
})

test('leading-dot / wildcard rules normalize to the same subtree rule', () => {
  assert.equal(matchBlockedRule('https://api.example.com/', ['.example.com']), 'example.com')
  assert.equal(matchBlockedRule('https://example.com/', ['*.example.com']), 'example.com')
  assert.equal(matchBlockedRule('about:blank', ['example.com']), undefined)
})

test('normalizeBlockedDomains drops invalid entries and dedupes while keeping order', () => {
  assert.deepEqual(normalizeBlockedDomains([' B.com ', '.a.com', 'b.com', '', 'bad domain', '*.A.com']), ['b.com', 'a.com'])
  assert.deepEqual(normalizeBlockedDomains(undefined), [])
  assert.deepEqual(normalizeBlockedDomains('discord.com'), [])
})

test('cookieGroupDomain rolls subdomains up to the registrable root', () => {
  assert.equal(cookieGroupDomain('.example.com'), 'example.com')
  assert.equal(cookieGroupDomain('accounts.example.com'), 'example.com')
  assert.equal(cookieGroupDomain('www.example.com'), 'example.com')
  assert.equal(cookieGroupDomain('.google.co.uk'), 'google.co.uk')
  assert.equal(cookieGroupDomain('a.b.example.co.uk'), 'example.co.uk')
  assert.equal(cookieGroupDomain('127.0.0.1'), '127.0.0.1')
  assert.equal(cookieGroupDomain('localhost'), 'localhost')
  assert.equal(cookieGroupDomain(''), '')
})

test('buildSiteInventory aggregates cookie counts by root and merges revoked rules', () => {
  const cookies = [
    { domain: '.example.com' },
    { domain: 'example.com' },
    { domain: 'accounts.example.com' },
    { domain: '.discord.com' },
    { domain: '.github.com' },
  ]
  const sites = buildSiteInventory(cookies, ['Discord.com', 'news.ycombinator.com', 'duplicate.test', 'news.ycombinator.com'])
  assert.deepEqual(sites, [
    { domain: 'discord.com', cookieCount: 1, blocked: true },
    { domain: 'duplicate.test', cookieCount: 0, blocked: true },
    { domain: 'example.com', cookieCount: 3, blocked: false },
    { domain: 'github.com', cookieCount: 1, blocked: false },
    { domain: 'news.ycombinator.com', cookieCount: 0, blocked: true },
  ])
})

test('a revoked parent marks subdomain rows blocked and a revoked rule with no cookies still appears', () => {
  const sites = buildSiteInventory([{ domain: 'api.example.org' }, { domain: 'other.test' }], ['example.org'])
  assert.deepEqual(sites, [
    { domain: 'example.org', cookieCount: 1, blocked: true },
    { domain: 'other.test', cookieCount: 1, blocked: false },
  ])
  // api.example.org rolled into example.org (already the rule row), so only the rule row exists.
  assert.equal(sites.some((row) => row.domain === 'api.example.org'), false)
})
