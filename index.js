import express from "express";
import "dotenv/config";
import cors from "cors";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { MongoClient, ObjectId } from "mongodb";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { sampleStudios } from "./seedData.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const port = Number(process.env.PORT) || 8000;
const clientUrl = (process.env.CLIENT_URL || "http://localhost:3000").replace(
  /\/+$/,
  ""
);
const allowedOrigins = [
  clientUrl,
  "http://localhost:3000",
  "http://127.0.0.1:3000",
];

function isAllowedOrigin(origin) {
  if (allowedOrigins.includes(origin)) return true;
  try {
    // Allow Vercel preview/production domains for the deployed client.
    return new URL(origin).hostname.endsWith(".vercel.app");
  } catch {
    return false;
  }
}

// Serverless hosts (Vercel/Lambda) ship the code in a read-only bundle
// (/var/task) and only the OS temp directory is writable, so local file
// uploads must go to os.tmpdir() there instead of server/uploads.
const isServerless =
  Boolean(process.env.VERCEL) || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

const uploadsDir = isServerless
  ? path.join(os.tmpdir(), "studiospace-uploads")
  : path.join(__dirname, "uploads");

try {
  if (!fs.existsSync(uploadsDir)) {
    fs.mkdirSync(uploadsDir, { recursive: true });
  }
} catch (err) {
  console.error(
    `Could not create uploads directory at ${uploadsDir}:`,
    err.message
  );
}

if (isServerless && !process.env.POSTIMAGE_API_KEY) {
  console.warn(
    "Running on a serverless host without POSTIMAGE_API_KEY: uploaded images " +
      "are written to the ephemeral temp directory and will disappear after a " +
      "cold start. Set POSTIMAGE_API_KEY for persistent image hosting."
  );
}

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || isAllowedOrigin(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    credentials: true,
  })
);
app.use(express.json({ limit: "15mb" }));
app.use("/uploads", express.static(uploadsDir));

// Serverless hosts load the module per cold start, so wait for the MongoDB
// connection before any route handler reads from the collections.
app.use(async (_req, res, next) => {
  if (db) return next();
  try {
    await ensureDb();
    next();
  } catch (err) {
    console.error("MongoDB unavailable:", err?.message || err);
    res.status(503).json({
      error: "Database unavailable. Please try again.",
      detail: err?.message || "Unknown database error",
    });
  }
});

const mongoUri = process.env.MONGO_URI;
if (!mongoUri) {
  console.error("Missing MONGO_URI in server/.env");
  process.exit(1);
}

const clientBaseUrl = clientUrl.replace(/\/+$/, "");
const JWKS = createRemoteJWKSet(
  new URL(`${clientBaseUrl}/api/auth/jwks`)
);

let client = new MongoClient(mongoUri, {
  serverSelectionTimeoutMS: 8000,
  connectTimeoutMS: 8000,
});
let dbReady = null;
let db;
let studiosCollection;
let bookingsCollection;
let wishlistsCollection;
let uploadsCollection;

function timeToMinutes(timeStr) {
  if (typeof timeStr !== "string" || !/^\d{2}:\d{2}$/.test(timeStr)) {
    return NaN;
  }
  const [hours, minutes] = timeStr.split(":").map(Number);
  if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) return NaN;
  return hours * 60 + minutes;
}

function isValidObjectId(id) {
  return typeof id === "string" && ObjectId.isValid(id) && String(new ObjectId(id)) === id;
}

async function seedDatabaseIfEmpty() {
  const count = await studiosCollection.countDocuments();
  if (count === 0) {
    const result = await studiosCollection.insertMany(sampleStudios);
    const insertedIds = Object.values(result.insertedIds).map((id) => String(id));
    if (insertedIds.length > 0) {
      const tomorrow = new Date(Date.now() + 86400000).toISOString().split("T")[0];
      await bookingsCollection.insertOne({
        studioId: insertedIds[0],
        studioTitle: sampleStudios[0].title,
        studioImage: sampleStudios[0].imageUrl,
        studioCategory: sampleStudios[0].category,
        studioLocation: sampleStudios[0].location,
        ownerEmail: sampleStudios[0].ownerEmail,
        ownerName: sampleStudios[0].ownerName,
        userEmail: "demo.creator@studiospace.dev",
        userName: "Demo Filmmaker",
        date: tomorrow,
        startTime: "10:00",
        endTime: "13:00",
        hours: 3,
        hourlyRate: sampleStudios[0].hourlyRate,
        securityDeposit: sampleStudios[0].securityDeposit,
        totalAmount: sampleStudios[0].hourlyRate * 3 + sampleStudios[0].securityDeposit,
        notes: "Editorial lookbook shoot (pre-confirmed slot for availability demo).",
        status: "Confirmed",
        createdAt: new Date().toISOString(),
      });
    }
    console.log(`Seeded ${insertedIds.length} studios into MongoDB.`);
  }
}

async function connectToMongoDB() {
  try {
    await client.connect();
  } catch (err) {
    // If the driver's topology is in a bad state, start fresh on the next try.
    try {
      await client.close();
    } catch {
      // ignore close errors
    }
    client = new MongoClient(mongoUri, {
      serverSelectionTimeoutMS: 8000,
      connectTimeoutMS: 8000,
    });
    throw err;
  }
  db = client.db("studiospace");
  studiosCollection = db.collection("studios");
  bookingsCollection = db.collection("bookings");
  wishlistsCollection = db.collection("wishlists");
  uploadsCollection = db.collection("uploads");
  console.log("Connected to MongoDB (studiospace database).");
  await seedDatabaseIfEmpty();
}

// Share one in-flight connection attempt; on failure clear it so the next
// request retries instead of being stuck with a permanently rejected promise.
function ensureDb() {
  if (db) return Promise.resolve();
  if (!dbReady) {
    dbReady = connectToMongoDB().catch((err) => {
      dbReady = null;
      throw err;
    });
  }
  return dbReady;
}

// Verify the Better Auth JWT (Bearer token) against the Next.js app's JWKS endpoint
async function verifyJWT(req, res, next) {
  const authHeader = req.headers.authorization;
  const token =
    authHeader && authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : null;

  if (!token) {
    return res
      .status(401)
      .json({ error: "Unauthorized: Missing bearer token" });
  }

  try {
    const { payload } = await jwtVerify(token, JWKS);
    if (!payload?.email) {
      return res
        .status(401)
        .json({ error: "Unauthorized: Invalid token payload" });
    }

    req.user = {
      id: String(payload.sub || payload.id || ""),
      email: String(payload.email),
      name: String(payload.name || "Creator"),
      image: payload.image ? String(payload.image) : "",
    };
    next();
  } catch (err) {
    return res
      .status(401)
      .json({ error: "Unauthorized: Invalid or expired authentication token" });
  }
}

app.get("/", (_req, res) => {
  res.json({
    service: "StudioSpace API",
    status: "running",
    database: Boolean(db),
  });
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, timestamp: new Date().toISOString() });
});

// Ignore a localhost SERVER_PUBLIC_URL when the request came through a deployed host.
function getPublicServerBase(req) {
  const host = req.get("x-forwarded-host") || req.get("host") || "";
  const proto = (req.get("x-forwarded-proto") || req.protocol || "https")
    .split(",")[0]
    .trim();
  let configured = "";
  try {
    configured = new URL((process.env.SERVER_PUBLIC_URL || "").trim()).origin;
  } catch {
    // Missing or malformed env value: fall back to the request host below.
  }
  const configuredIsLocal =
    /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(configured);
  const requestIsLocal = /^(localhost|127\.0\.0\.1)(:|\/|$)/i.test(host);
  if (configured && !(configuredIsLocal && !requestIsLocal)) return configured;
  return host ? `${proto}://${host}` : `http://localhost:${port}`;
}

// Image upload endpoint supporting PostImage upload + reliable local hosted fallback
app.post("/api/upload", verifyJWT, async (req, res) => {
  try {
    const { fileName = "studio.png", mimeType = "image/png", base64Data } =
      req.body || {};

    if (!base64Data || typeof base64Data !== "string") {
      return res.status(400).json({ error: "Image data is required." });
    }

    const cleanBase64 = base64Data.replace(/^data:image\/\w+;base64,/, "");
    const buffer = Buffer.from(cleanBase64, "base64");

    if (buffer.length === 0 || buffer.length > 8 * 1024 * 1024) {
      return res
        .status(400)
        .json({ error: "Image must be non-empty and under 8MB." });
    }

    // Attempt PostImage API upload if API key is configured
    if (process.env.POSTIMAGE_API_KEY) {
      try {
        const formBody = new URLSearchParams({
          key: process.env.POSTIMAGE_API_KEY,
          o: "2b819584285c102318568238c7d4a4c7",
          m: "59c2ad4b46b0c1e12b5703302bff0120",
          version: "1.0.1",
          portable: "1",
          name: fileName.replace(/\.[^/.]+$/, ""),
          type: mimeType.split("/")[1] || "png",
          image: cleanBase64,
        });
        const postRes = await fetch("https://api.postimage.org/1/upload", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: formBody.toString(),
        });
        if (postRes.ok) {
          const xmlText = await postRes.text();
          const directMatch = xmlText.match(/<direct_link>(.*?)<\/direct_link>/);
          const pageMatch = xmlText.match(/<page>(.*?)<\/page>/);
          const resolvedUrl = directMatch?.[1] || pageMatch?.[1];
          if (resolvedUrl) {
            return res.json({ url: resolvedUrl, provider: "postimage" });
          }
        }
      } catch {
        // Fallback to local static hosting below
      }
    }

    // Persistent fallback when PostImage API key is not configured: store the
    // image in MongoDB so it survives serverless cold starts.
    const inserted = await uploadsCollection.insertOne({
      data: buffer,
      mimeType,
      fileName,
      createdAt: new Date().toISOString(),
    });
    const serverBase = getPublicServerBase(req);
    return res.json({
      url: `${serverBase}/api/uploads/${inserted.insertedId}`,
      provider: "studiospace-storage",
    });
  } catch (err) {
    console.error("Upload error:", err);
    return res.status(500).json({ error: "Failed to upload image." });
  }
});

app.get("/api/uploads/:id", async (req, res) => {
  try {
    if (!isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Image not found." });
    }
    const file = await uploadsCollection.findOne({
      _id: new ObjectId(req.params.id),
    });
    if (!file?.data) {
      return res.status(404).json({ error: "Image not found." });
    }
    res.set("Content-Type", file.mimeType || "image/png");
    res.set("Cache-Control", "public, max-age=31536000, immutable");
    res.send(Buffer.isBuffer(file.data) ? file.data : Buffer.from(file.data.buffer));
  } catch (err) {
    console.error("Image fetch error:", err);
    res.status(500).json({ error: "Failed to load image." });
  }
});

// Featured Studios: top 6 rated/newest using .limit(6)
app.get("/api/studios/featured", async (_req, res) => {
  try {
    const studios = await studiosCollection
      .find({})
      .sort({ rating: -1, createdAt: -1 })
      .limit(6)
      .toArray();
    res.json({ studios });
  } catch (err) {
    console.error("Error fetching featured studios:", err);
    res.status(500).json({ error: "Failed to load featured studios." });
  }
});

// Explore Studios with search, category, price filter, and sorting
app.get("/api/studios", async (req, res) => {
  try {
    const { search, category, minPrice, maxPrice, sort = "newest" } = req.query;
    const query = {};

    if (category && category !== "All") {
      query.category = String(category);
    }

    if (search && String(search).trim() !== "") {
      const regex = new RegExp(String(search).trim(), "i");
      query.$or = [
        { title: regex },
        { location: regex },
        { overview: regex },
        { category: regex },
        { amenities: regex },
      ];
    }

    if (minPrice || maxPrice) {
      query.hourlyRate = {};
      if (minPrice && !Number.isNaN(Number(minPrice))) {
        query.hourlyRate.$gte = Number(minPrice);
      }
      if (maxPrice && !Number.isNaN(Number(maxPrice))) {
        query.hourlyRate.$lte = Number(maxPrice);
      }
    }

    let sortObj = { createdAt: -1 };
    if (sort === "rating") sortObj = { rating: -1, createdAt: -1 };
    else if (sort === "price-asc") sortObj = { hourlyRate: 1 };
    else if (sort === "price-desc") sortObj = { hourlyRate: -1 };

    const studios = await studiosCollection.find(query).sort(sortObj).toArray();
    res.json({ studios });
  } catch (err) {
    console.error("Error fetching studios:", err);
    res.status(500).json({ error: "Failed to load studios." });
  }
});

// Get single studio details
app.get("/api/studios/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(404).json({ error: "Studio not found." });
    }
    const studio = await studiosCollection.findOne({ _id: new ObjectId(id) });
    if (!studio) {
      return res.status(404).json({ error: "Studio not found." });
    }
    res.json({ studio });
  } catch (err) {
    console.error("Error fetching studio details:", err);
    res.status(500).json({ error: "Failed to load studio details." });
  }
});

// Create studio (Protected by JWT HTTPOnly Cookie)
app.post("/api/studios", verifyJWT, async (req, res) => {
  try {
    const {
      title,
      category,
      hourlyRate,
      securityDeposit,
      maxCapacity,
      location,
      imageUrl,
      gallery,
      amenities,
      overview,
    } = req.body || {};

    if (!title || !category || !location || !imageUrl || !overview) {
      return res
        .status(400)
        .json({ error: "Please fill out all required studio fields." });
    }

    const parsedRate = Number(hourlyRate);
    const parsedDeposit = Number(securityDeposit || 0);
    const parsedCapacity = Number(maxCapacity || 1);

    if (Number.isNaN(parsedRate) || parsedRate <= 0) {
      return res
        .status(400)
        .json({ error: "Hourly rate must be a positive number." });
    }

    const normalizedGallery =
      Array.isArray(gallery) && gallery.length > 0
        ? gallery.filter(Boolean)
        : [String(imageUrl).trim()];

    if (!normalizedGallery.includes(String(imageUrl).trim())) {
      normalizedGallery.unshift(String(imageUrl).trim());
    }

    const newStudio = {
      title: String(title).trim(),
      category: String(category).trim(),
      hourlyRate: parsedRate,
      securityDeposit: Math.max(0, parsedDeposit),
      maxCapacity: Math.max(1, parsedCapacity),
      location: String(location).trim(),
      imageUrl: String(imageUrl).trim(),
      gallery: normalizedGallery,
      amenities: Array.isArray(amenities) ? amenities.map(String) : [],
      overview: String(overview).trim(),
      ownerName: req.user.name,
      ownerEmail: req.user.email,
      ownerImage: req.user.image || "",
      rating: 5.0,
      reviewCount: 0,
      reviews: [],
      createdAt: new Date().toISOString(),
    };

    const result = await studiosCollection.insertOne(newStudio);
    res.status(201).json({
      studio: { ...newStudio, _id: result.insertedId },
      message: "Studio listed successfully!",
    });
  } catch (err) {
    console.error("Create studio error:", err);
    res.status(500).json({ error: "Failed to create studio listing." });
  }
});

// My Studio Listings (Protected)
app.get("/api/my-listings", verifyJWT, async (req, res) => {
  try {
    const studios = await studiosCollection
      .find({ ownerEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ studios });
  } catch (err) {
    console.error("My listings error:", err);
    res.status(500).json({ error: "Failed to fetch your studio listings." });
  }
});

// Update Studio (Protected + Owner verification)
app.patch("/api/studios/:id", verifyJWT, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(404).json({ error: "Studio not found." });
    }

    const existing = await studiosCollection.findOne({ _id: new ObjectId(id) });
    if (!existing) {
      return res.status(404).json({ error: "Studio not found." });
    }

    if (existing.ownerEmail !== req.user.email) {
      return res
        .status(403)
        .json({ error: "Forbidden: You can only edit your own studios." });
    }

    const {
      title,
      category,
      hourlyRate,
      securityDeposit,
      maxCapacity,
      location,
      imageUrl,
      gallery,
      amenities,
      overview,
    } = req.body || {};

    const updateFields = {};
    if (title !== undefined) updateFields.title = String(title).trim();
    if (category !== undefined) updateFields.category = String(category).trim();
    if (hourlyRate !== undefined) {
      const rate = Number(hourlyRate);
      if (Number.isNaN(rate) || rate <= 0) {
        return res.status(400).json({ error: "Invalid hourly rate." });
      }
      updateFields.hourlyRate = rate;
    }
    if (securityDeposit !== undefined) {
      updateFields.securityDeposit = Math.max(0, Number(securityDeposit));
    }
    if (maxCapacity !== undefined) {
      updateFields.maxCapacity = Math.max(1, Number(maxCapacity));
    }
    if (location !== undefined) updateFields.location = String(location).trim();
    if (imageUrl !== undefined) updateFields.imageUrl = String(imageUrl).trim();
    if (gallery !== undefined && Array.isArray(gallery)) {
      const nextGallery = gallery.filter(Boolean);
      const primary = updateFields.imageUrl || existing.imageUrl;
      if (primary && !nextGallery.includes(primary)) {
        nextGallery.unshift(primary);
      }
      updateFields.gallery = nextGallery;
    } else if (updateFields.imageUrl) {
      updateFields.gallery = [updateFields.imageUrl];
    }
    if (amenities !== undefined && Array.isArray(amenities)) {
      updateFields.amenities = amenities.map(String);
    }
    if (overview !== undefined) updateFields.overview = String(overview).trim();
    updateFields.updatedAt = new Date().toISOString();

    await studiosCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: updateFields }
    );

    const updated = await studiosCollection.findOne({ _id: new ObjectId(id) });
    res.json({ studio: updated, message: "Studio updated successfully!" });
  } catch (err) {
    console.error("Update studio error:", err);
    res.status(500).json({ error: "Failed to update studio." });
  }
});

// Delete Studio (Protected + Owner verification)
app.delete("/api/studios/:id", verifyJWT, async (req, res) => {
  try {
    const { id } = req.params;
    if (!isValidObjectId(id)) {
      return res.status(404).json({ error: "Studio not found." });
    }

    const existing = await studiosCollection.findOne({ _id: new ObjectId(id) });
    if (!existing) {
      return res.status(404).json({ error: "Studio not found." });
    }

    if (existing.ownerEmail !== req.user.email) {
      return res
        .status(403)
        .json({ error: "Forbidden: You can only delete your own studios." });
    }

    await studiosCollection.deleteOne({ _id: new ObjectId(id) });
    res.json({ message: "Studio deleted successfully." });
  } catch (err) {
    console.error("Delete studio error:", err);
    res.status(500).json({ error: "Failed to delete studio." });
  }
});

// Add Review to Studio (Protected)
app.post("/api/studios/:id/reviews", verifyJWT, async (req, res) => {
  try {
    const { id } = req.params;
    const { rating, comment } = req.body || {};

    if (!isValidObjectId(id)) {
      return res.status(404).json({ error: "Studio not found." });
    }

    const numericRating = Number(rating);
    if (
      Number.isNaN(numericRating) ||
      numericRating < 1 ||
      numericRating > 5 ||
      !comment ||
      !String(comment).trim()
    ) {
      return res
        .status(400)
        .json({ error: "Please provide a rating (1-5) and a comment." });
    }

    const studio = await studiosCollection.findOne({ _id: new ObjectId(id) });
    if (!studio) {
      return res.status(404).json({ error: "Studio not found." });
    }

    const newReview = {
      author: req.user.name,
      authorEmail: req.user.email,
      rating: numericRating,
      comment: String(comment).trim(),
      createdAt: new Date().toISOString(),
    };

    const existingReviews = Array.isArray(studio.reviews) ? studio.reviews : [];
    const updatedReviews = [newReview, ...existingReviews];
    const avg =
      updatedReviews.reduce((sum, r) => sum + Number(r.rating || 0), 0) /
      updatedReviews.length;

    await studiosCollection.updateOne(
      { _id: new ObjectId(id) },
      {
        $set: {
          reviews: updatedReviews,
          reviewCount: updatedReviews.length,
          rating: Number(avg.toFixed(1)),
        },
      }
    );

    const updatedStudio = await studiosCollection.findOne({
      _id: new ObjectId(id),
    });
    res.status(201).json({ studio: updatedStudio, message: "Review posted!" });
  } catch (err) {
    console.error("Review error:", err);
    res.status(500).json({ error: "Failed to post review." });
  }
});

// Availability preview for a studio on a given date
app.get("/api/bookings/availability/:studioId", async (req, res) => {
  try {
    const { studioId } = req.params;
    const { date } = req.query;
    const query = { studioId: String(studioId), status: "Confirmed" };
    if (date) query.date = String(date);

    const confirmedSlots = await bookingsCollection
      .find(query, {
        projection: { date: 1, startTime: 1, endTime: 1, status: 1 },
      })
      .sort({ date: 1, startTime: 1 })
      .toArray();

    res.json({ bookedSlots: confirmedSlots });
  } catch (err) {
    console.error("Availability error:", err);
    res.status(500).json({ error: "Failed to check availability." });
  }
});

// Challenge 1 & 2: Create Booking (JWT Protected + Double-Booking Prevention against Confirmed bookings)
app.post("/api/bookings", verifyJWT, async (req, res) => {
  try {
    const { studioId, date, startTime, endTime, notes = "" } = req.body || {};

    if (!studioId || !isValidObjectId(studioId) || !date || !startTime || !endTime) {
      return res
        .status(400)
        .json({ error: "Studio, date, start time, and end time are required." });
    }

    const startMinutes = timeToMinutes(startTime);
    const endMinutes = timeToMinutes(endTime);
    if (
      Number.isNaN(startMinutes) ||
      Number.isNaN(endMinutes) ||
      endMinutes <= startMinutes
    ) {
      return res
        .status(400)
        .json({ error: "End time must be after start time." });
    }

    const studio = await studiosCollection.findOne({
      _id: new ObjectId(studioId),
    });
    if (!studio) {
      return res.status(404).json({ error: "Studio not found." });
    }

    // Challenge 2: Check overlap against existing "Confirmed" bookings on the same studio and date
    const confirmedBookings = await bookingsCollection
      .find({
        studioId: String(studioId),
        date: String(date),
        status: "Confirmed",
      })
      .toArray();

    const conflict = confirmedBookings.find((b) => {
      const bStart = timeToMinutes(b.startTime);
      const bEnd = timeToMinutes(b.endTime);
      return bStart < endMinutes && bEnd > startMinutes;
    });

    if (conflict) {
      return res.status(409).json({
        error: `Double-booking prevented: This studio already has a Confirmed reservation on ${date} from ${conflict.startTime} to ${conflict.endTime}. Please choose a non-overlapping slot.`,
      });
    }

    const hours = Number(((endMinutes - startMinutes) / 60).toFixed(2));
    const hourlyRate = Number(studio.hourlyRate);
    const securityDeposit = Number(studio.securityDeposit || 0);
    const totalAmount = Number((hours * hourlyRate + securityDeposit).toFixed(2));

    const newBooking = {
      studioId: String(studio._id),
      studioTitle: studio.title,
      studioImage: studio.imageUrl,
      studioCategory: studio.category,
      studioLocation: studio.location,
      ownerEmail: studio.ownerEmail,
      ownerName: studio.ownerName,
      userEmail: req.user.email,
      userName: req.user.name,
      date: String(date),
      startTime: String(startTime),
      endTime: String(endTime),
      hours,
      hourlyRate,
      securityDeposit,
      totalAmount,
      notes: String(notes).trim(),
      status: "Pending",
      createdAt: new Date().toISOString(),
    };

    const result = await bookingsCollection.insertOne(newBooking);
    res.status(201).json({
      booking: { ...newBooking, _id: result.insertedId },
      message: "Booking request submitted with status Pending!",
    });
  } catch (err) {
    console.error("Booking create error:", err);
    res.status(500).json({ error: "Failed to create booking." });
  }
});

// Get logged-in user's bookings
app.get("/api/bookings", verifyJWT, async (req, res) => {
  try {
    const bookings = await bookingsCollection
      .find({ userEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ bookings });
  } catch (err) {
    console.error("Fetch bookings error:", err);
    res.status(500).json({ error: "Failed to load your bookings." });
  }
});

// Get incoming bookings for studios owned by logged-in host
app.get("/api/host-bookings", verifyJWT, async (req, res) => {
  try {
    const bookings = await bookingsCollection
      .find({ ownerEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();
    res.json({ bookings });
  } catch (err) {
    console.error("Fetch host bookings error:", err);
    res.status(500).json({ error: "Failed to load host bookings." });
  }
});

// Update booking status (Cancel Pending by renter, or Confirm/Complete/Cancel by studio host)
app.patch("/api/bookings/:id", verifyJWT, async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body || {};

    if (!isValidObjectId(id)) {
      return res.status(404).json({ error: "Booking not found." });
    }

    const allowedStatuses = ["Pending", "Confirmed", "Completed", "Cancelled"];
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({ error: "Invalid booking status." });
    }

    const booking = await bookingsCollection.findOne({
      _id: new ObjectId(id),
    });
    if (!booking) {
      return res.status(404).json({ error: "Booking not found." });
    }

    const isRenter = booking.userEmail === req.user.email;
    const isHost = booking.ownerEmail === req.user.email;

    if (!isRenter && !isHost) {
      return res.status(403).json({ error: "Forbidden." });
    }

    // Renters can only cancel their own Pending bookings
    if (isRenter && !isHost) {
      if (status !== "Cancelled" || booking.status !== "Pending") {
        return res.status(403).json({
          error: "Creators can only cancel bookings that are currently Pending.",
        });
      }
    }

    // If host is confirming a booking, enforce Challenge 2 overlap check
    if (status === "Confirmed" && booking.status !== "Confirmed") {
      const startMin = timeToMinutes(booking.startTime);
      const endMin = timeToMinutes(booking.endTime);
      const otherConfirmed = await bookingsCollection
        .find({
          _id: { $ne: new ObjectId(id) },
          studioId: booking.studioId,
          date: booking.date,
          status: "Confirmed",
        })
        .toArray();

      const conflict = otherConfirmed.find((b) => {
        const bStart = timeToMinutes(b.startTime);
        const bEnd = timeToMinutes(b.endTime);
        return bStart < endMin && bEnd > startMin;
      });

      if (conflict) {
        return res.status(409).json({
          error: `Cannot confirm: overlaps with an existing Confirmed slot (${conflict.startTime} - ${conflict.endTime}).`,
        });
      }
    }

    await bookingsCollection.updateOne(
      { _id: new ObjectId(id) },
      { $set: { status, updatedAt: new Date().toISOString() } }
    );

    const updated = await bookingsCollection.findOne({
      _id: new ObjectId(id),
    });
    res.json({ booking: updated, message: `Booking marked as ${status}.` });
  } catch (err) {
    console.error("Update booking error:", err);
    res.status(500).json({ error: "Failed to update booking." });
  }
});

// Optional Requirement: Saved Studios Wishlist
app.get("/api/wishlist", verifyJWT, async (req, res) => {
  try {
    const items = await wishlistsCollection
      .find({ userEmail: req.user.email })
      .sort({ createdAt: -1 })
      .toArray();

    const studioIds = items
      .map((item) => item.studioId)
      .filter((id) => isValidObjectId(id))
      .map((id) => new ObjectId(id));

    const studios =
      studioIds.length > 0
        ? await studiosCollection.find({ _id: { $in: studioIds } }).toArray()
        : [];

    res.json({
      studioIds: items.map((i) => i.studioId),
      studios,
    });
  } catch (err) {
    console.error("Wishlist fetch error:", err);
    res.status(500).json({ error: "Failed to load saved studios." });
  }
});

app.post("/api/wishlist/toggle", verifyJWT, async (req, res) => {
  try {
    const { studioId } = req.body || {};
    if (!studioId || !isValidObjectId(studioId)) {
      return res.status(400).json({ error: "Valid studioId is required." });
    }

    const existing = await wishlistsCollection.findOne({
      userEmail: req.user.email,
      studioId: String(studioId),
    });

    if (existing) {
      await wishlistsCollection.deleteOne({ _id: existing._id });
      return res.json({ saved: false, message: "Removed from Saved Studios." });
    }

    await wishlistsCollection.insertOne({
      userEmail: req.user.email,
      studioId: String(studioId),
      createdAt: new Date().toISOString(),
    });
    return res.json({ saved: true, message: "Saved to Wishlist!" });
  } catch (err) {
    console.error("Wishlist toggle error:", err);
    res.status(500).json({ error: "Failed to update wishlist." });
  }
});

// Dashboard overview stats
app.get("/api/dashboard/stats", verifyJWT, async (req, res) => {
  try {
    const [myListings, myBookings, hostBookings, wishlistCount] =
      await Promise.all([
        studiosCollection.find({ ownerEmail: req.user.email }).toArray(),
        bookingsCollection.find({ userEmail: req.user.email }).toArray(),
        bookingsCollection.find({ ownerEmail: req.user.email }).toArray(),
        wishlistsCollection.countDocuments({ userEmail: req.user.email }),
      ]);

    const hostRevenue = hostBookings
      .filter((b) => b.status === "Confirmed" || b.status === "Completed")
      .reduce((sum, b) => sum + Number(b.totalAmount || 0), 0);

    res.json({
      stats: {
        totalListings: myListings.length,
        myBookingsCount: myBookings.length,
        incomingBookingsCount: hostBookings.length,
        wishlistCount,
        hostRevenue,
      },
      myListings,
      myBookings,
      hostBookings,
    });
  } catch (err) {
    console.error("Dashboard stats error:", err);
    res.status(500).json({ error: "Failed to fetch dashboard stats." });
  }
});

if (isServerless) {
  // Vercel invokes the exported Express app per request; no port to bind.
  ensureDb().catch((err) => {
    console.error("Failed to connect to MongoDB:", err?.message || err);
  });
} else {
  ensureDb()
    .then(() => {
      app.listen(port, () => {
        console.log(`StudioSpace server listening on port ${port}`);
      });
    })
    .catch((err) => {
      console.error("Failed to connect to MongoDB:", err);
      process.exit(1);
    });
}

export default app;  
