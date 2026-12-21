import { openStore } from '../api/store.mjs'
const store = openStore()
const base = process.env.BASE_URL || 'http://127.0.0.1:8787'
console.log(new URL('/#invite='+store.invite(store.first()?24*3600000:undefined),base).href)
store.db.close()
