import "dotenv/config";
import { MongoClient } from "mongodb";

const c = new MongoClient(process.env.MONGO_URI);
await c.connect();
const db = c.db("studiospace");
const found = new Map();
function walk(v, where) {
  if (typeof v === "string") {
    for (const m of v.match(/https?:\/\/[^\s"'<>]+/g) || []) {
      const key = m.replace(/[),.;]+$/, "");
      if (!/^https?:\/\/(localhost|127\.0\.0\.1)/.test(key)) {
        if (!found.has(key)) found.set(key, new Set());
        found.get(key).add(where);
      }
    }
  } else if (v && typeof v === "object") {
    for (const [k, x] of Object.entries(v)) walk(x, `${where}.${k}`);
  }
}
for (const { name } of await db.listCollections().toArray()) {
  for (const doc of await db.collection(name).find({}).toArray()) {
    walk(doc, `${name}:${doc._id}`);
  }
}
const okHosts =
  /^https:\/\/(images\.unsplash\.com|server-rho-lime-59\.vercel\.app|studio-client-eta\.vercel\.app|lh3\.googleusercontent\.com)/;
for (const [url, where] of found) {
  if (!okHosts.test(url)) console.log(url, "<-", [...where].join(","));
}
await c.close();
