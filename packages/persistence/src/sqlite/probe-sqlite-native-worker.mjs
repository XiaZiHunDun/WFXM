import Database from "better-sqlite3"

const db = new Database(":memory:")
db.prepare("select 1 as ok").get()
db.close()
