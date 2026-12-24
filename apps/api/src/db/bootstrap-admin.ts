import { saveAdministrator } from "./administrators.js";
import { db } from "./database.js";

const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const password = process.env.ADMIN_PASSWORD;
const name = process.env.ADMIN_NAME?.trim() || "Administrator";

if (!email || !/^\S+@\S+\.\S+$/.test(email)) {
  throw new Error("ADMIN_EMAIL must be a valid email address");
}

if (!password || password.length < 12) {
  throw new Error("ADMIN_PASSWORD must contain at least 12 characters");
}

try {
  const outcome = await saveAdministrator({ email, password, name });
  console.log(`Administrator ${outcome}: ${email}`);
} finally {
  await db.close();
}
