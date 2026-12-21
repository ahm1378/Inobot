import test from 'node:test'
import assert from 'node:assert/strict'
import {computerURL,guardComputerText} from '../api/computer-url.mjs'
import {assignment} from '../api/pilot.mjs'

const root='https://example.org'
function blocked(fn,value){
  assert.throws(()=>fn(value),error=>{
    assert.equal(error.status,400)
    assert.equal(error.public,true)
    assert.doesNotMatch(error.message,/sample-value/)
    return true
  },value)
}

test('computer links retain the public HTTPS checks and preserve ordinary anchors and routes',()=>{
  assert.equal(computerURL('https://www.saucedemo.com/'),'https://www.saucedemo.com/')
  assert.equal(computerURL('HTTPS://EXAMPLE.ORG#chapter-2'),root+'/#chapter-2')
  for(const path of [
    '/store/items/12345?sort=price&order=asc#reviews',
    '/#/', '/#/catalog/4?color=blue&sort=price', '/#!/book/18?page=3',
    '/docs/password-security#reset-password', '/docs/access-token', '/auth/login',
    '/account/settings?tab=profile', '/search?q=password+manager', '/search?q=100%25',
    '/wiki/کتاب#فصل-۲', '/items/a%2Fb?query=tea%20%26%20coffee#more%23info',
    '/article?next=%2Fguide%3Flang%3Den%26page%3D7',
    '/products/b8ae1966-1b4e-4e16-b482-c9d4378a72a3?monkey=banana'
  ]){
    const raw=root+path
    assert.equal(computerURL(raw),new URL(raw).href)
    assert.doesNotThrow(()=>guardComputerText('صفحهٔ '+raw+' رو باز کن.'))
  }
  for(const raw of ['http://example.org/','https://127.0.0.1/','https://app.inobot.example/',root+':443/',
    root+'/%2E%2E/test',root+'/#bad%0dline',root+'/#%E2%80%AEabc',root+'/%zz',root+'/%FF',root+'/#bad\\path',
    root+'/#'+'a'.repeat(2048),null,{}])blocked(computerURL,raw)
})

test('secret URL components are rejected before use and inside a computer prompt',()=>{
  for(const raw of [
    'https://guest:sample-value@example.org/',
    ...[
      '/?access_token=', '/?clientSecret=', '/?id-token=', '/?secret=', '/?otp=', '/?sessionId=',
      '/?X-Amz-Credential=', '/?X-Goog-Signature=', '/?sig=', '/?refreshToken=', '/?api%5Fkey=',
      '/?user[password]=', '/?client%20secret=', '/?%2574oken=', '/?access%252Btoken=',
      '/;jsessionid=', '/#access_token=', '#token=', '/#/callback?code=', '/#section&Authorization=',
      '/#route?x=3&auth_token=', '/#?cl%69ent_secret=', '/#%252Foauth%253Fid_token%253D',
      '/products?next=https%3A%2F%2Fexample.org%2Fcb%3Frefresh_token%3D',
      '/?redirect=%252Fcb%2523%2561ccess%255ftoken%253D', '/path%3Fsession%3D',
      '/token/', '/%2574oken%252F', '/auth/refresh-token/', '/reset-password/', '/#/magic-link/',
      '/session/', '/signature/', '/users/%73ession%2F', '/#/%73ession-token/',
      '/?a=Bearer%20', '/#%7B%22password%22%3A%22', '/path/%73k-'+'x'.repeat(30),
      '/#eyJheader.eyJbody.', '/?q=ghp_'+'a'.repeat(20)
    ].map(path=>root+path+'sample-value')
  ]){
    blocked(computerURL,raw)
    blocked(guardComputerText,'Open '+raw+' and read the first paragraph.')
  }
})

test('declared secrets are blocked in prose, including Persian variants and escaped values',()=>{
  for(const prefix of [
    'the password is ', 'my PASSWORD for this account is ', 'password: ', 'the passcode is ', 'use password "',
    'verification code is ', 'API KEY = ', 'access token is ', 'Authorization: Bearer ',
    'password%2520is%2520', 'رمز عبور من ', 'رمز عبورم ', 'رمزم ', 'رمز حسابم ',
    'گذرواژه‌ام ', 'پسورد من اینه ', 'کد تایید من ', 'كد تأييدم ', 'کد ورود: ', 'توکن من ',
    'کلید دسترسی من ', 'گذرواژه = ', 'رمز عبور «', 'پسوورد من '
  ])blocked(guardComputerText,'Open the site. '+prefix+'sample-value')
  for(const text of [
    'Explain how a password manager works.', 'Open the password reset documentation.',
    'برای ورود خودم رمز عبور را وارد می‌کنم.', 'قیمت کالاهایی با ۵۰٪ تخفیف را فهرست کن.',
    'سایت https://www.saucedemo.com/ را باز کن. بعد از ورود، محصولات را از ارزان به گران مرتب کن، ۳ کالای ارزان را با قیمت و جمع کل در فایل prices.csv ذخیره کن.'
  ])assert.doesNotThrow(()=>guardComputerText(text))
})

test('computer assignment rejects secret prompts but keeps the navigation target and task',()=>{
  blocked(assignment,'Open https://example.org/#/account?%2574oken=sample-value')
  blocked(assignment,'Open https://example.org/ and sign in. The password is sample-value.')
  blocked(assignment,'صفحه را باز کن. رمز عبور من sample-value است.')
  const link='https://example.org/#/products?sort=price'
  assert.equal(assignment('Open '+link+' and list products').url,link)
  const task=assignment('سایت https://www.saucedemo.com/ را باز کن. بعد از ورود، محصولات را از ارزان به گران مرتب کن، ۳ کالای ارزان را با قیمت و جمع کل در فایل prices.csv ذخیره کن.')
  assert.equal(task.url,'https://www.saucedemo.com/')
  assert.equal(task.filename,'prices.csv')
  assert.deepEqual(task.rank,{count:3,descending:false})
})
