const express = require('express');
const cors = require('cors');
const multer = require('multer');
const cloudinary = require('cloudinary').v2;
const Replicate = require('replicate');
const mongoose = require('mongoose');

const app = express();
app.use(cors());
app.use(express.json());

// Timeout increased for slow AI
app.use((req, res, next) => {
    res.setTimeout(600000, () => { console.log('Timeout'); res.status(408).send('Timeout'); });
    next();
});

const upload = multer({ dest: 'uploads/' });

// 1. CONFIGURATION
cloudinary.config({
    cloud_name: 'dfxbyz1rm',
    api_key: '577222828258459',
    api_secret: 'Tgy_zvwd8G9EZK7GjWp-2CoMphk'
});

// ✅ SECURE: Uses the key from Render settings, not hardcoded here
const replicate = new Replicate({ 
    auth: process.env.REPLICATE_API_TOKEN 
});

const MODEL = "google/nano-banana";

// ✅ SECURE: Uses the Database URL from Render settings
const MONGO_URI = process.env.MONGO_URI;

mongoose.connect(MONGO_URI)
    .then(() => console.log("✅ MongoDB Connected"))
    .catch(err => console.error("❌ DB Error:", err));

// --- 2. SCHEMAS ---

const UserSchema = new mongoose.Schema({
    userId: { type: String, required: true, unique: true },
    credits: { type: Number, default: 3 }, // Free trial start
    adsWatchedToday: { type: Number, default: 0 },
    lastAdDate: { type: String, default: "" },
    isAdmin: { type: Boolean, default: false },
    referredBySalonId: { type: mongoose.Schema.Types.ObjectId, ref: 'Salon', default: null }
});
const User = mongoose.model('User', UserSchema);

const SalonSchema = new mongoose.Schema({
    ownerId: String,
    name: String,
    bio: String,
    plan: String, 
    lat: Number,
    lon: Number,
    address: String,
    rating: { type: Number, default: 5.0 },
    pendingCommission: { type: Number, default: 0.00 },
    totalEarnings: { type: Number, default: 0.00 }
});
const Salon = mongoose.model('Salon', SalonSchema);

// --- 3. HELPERS ---

async function getUser(userId) {
    let user = await User.findOne({ userId });
    if (!user) {
        user = new User({ userId });
        await user.save();
    }
    const today = new Date().toDateString();
    if (user.lastAdDate !== today) {
        user.adsWatchedToday = 0;
        user.lastAdDate = today;
        await user.save();
    }
    return user;
}

async function uploadToCloud(path) {
    console.log("Uploading to Cloudinary...");
    const res = await cloudinary.uploader.upload(path, {
        transformation: [{ width: 1024, crop: "limit" }, { quality: "auto" }]
    });
    return res.secure_url;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// SAFE RUN AI (With Retry Logic)
async function runAI(imageUrl, promptText, retryCount = 0) {
    const protectedPrompt = `${promptText}. Keep facial features exactly the same. Do not change the face. High quality.`;
    console.log(`--> 🍌 AI REQUEST (Attempt ${retryCount + 1}): "${protectedPrompt.substring(0, 40)}..."`);
    
    try {
        let prediction = await replicate.predictions.create({
            model: MODEL,
            input: {
                image_input: [imageUrl], 
                prompt: protectedPrompt,
                aspect_ratio: "match_input_image",
                output_format: "jpg",
                safety_filter_level: "block_only_high"
            }
        });

        prediction = await replicate.wait(prediction);
        if (prediction.status === 'failed') throw new Error("AI Processing Failed");
        
        const output = prediction.output;
        return Array.isArray(output) ? output[0] : output;

    } catch (error) {
        // HANDLE RATE LIMIT (429)
        if (error.message.includes("429") || error.toString().includes("Too Many Requests")) {
            console.log("⚠️ Rate Limit Hit. Waiting 10 seconds...");
            if (retryCount < 2) { // Try up to 2 times
                await sleep(10000); // Wait 10 seconds
                return runAI(imageUrl, promptText, retryCount + 1);
            }
        }
        throw error;
    }
}

// --- 4. ENDPOINTS ---

app.get('/', (req, res) => {
    res.send("Hair Savvy API is Running 🚀");
});

app.get('/salons', async (req, res) => {
    const salons = await Salon.find({});
    res.json(salons);
});

app.post('/register-salon', async (req, res) => {
    const { userId, name, bio, plan, lat, lon } = req.body;
    let salon = await Salon.findOne({ ownerId: userId });
    if (!salon) {
        salon = new Salon({ ownerId: userId });
    }
    salon.name = name;
    salon.bio = bio;
    salon.plan = plan;
    salon.lat = lat || 37.78825 + (Math.random() * 0.01);
    salon.lon = lon || -122.4324 + (Math.random() * 0.01);
    salon.address = "Verified Partner";
    
    await salon.save();
    res.json({ success: true, message: "Salon Profile Saved!" });
});

app.post('/generate-chain', upload.single('photo'), async (req, res) => {
    const { userId, hairStylePrompt, hairColorPrompt, beardPrompt } = req.body;
    
    if (!req.file) return res.status(400).json({ error: "No image file uploaded" });
    const filePath = req.file.path;

    let cost = 0;
    if (hairStylePrompt) cost += 2; 
    if (hairColorPrompt) cost += 1; 
    if (beardPrompt) cost += 2;     

    try {
        const user = await getUser(userId);
        if (!user.isAdmin) {
            if (user.credits < cost) return res.status(403).json({ error: "No Funds" });
            user.credits -= cost;
            await user.save();
        }

        let currentImage = await uploadToCloud(filePath);

        // 1. STYLE
        if (hairStylePrompt) {
            currentImage = await runAI(currentImage, `Change the hair style to: ${hairStylePrompt}`);
            // SLOW DOWN to prevent 429 Error
            console.log("⏳ Cooling down for rate limit..."); 
            await sleep(5000); 
        }

        // 2. COLOR
        if (hairColorPrompt) {
            currentImage = await runAI(currentImage, `Change the hair color to match this description: ${hairColorPrompt}`);
            console.log("⏳ Cooling down for rate limit...");
            await sleep(5000);
        }

        // 3. BEARD
        if (beardPrompt) {
            currentImage = await runAI(currentImage, `Change the beard to: ${beardPrompt}`);
        }

        res.json({ result: currentImage, credits_left: user.credits });

    } catch (error) {
        console.error("❌ FINAL ERROR:", error.message);
        // Refund logic
        if (cost > 0) {
            const user = await getUser(userId);
            if (!user.isAdmin) { user.credits += cost; await user.save(); }
        }
        
        if (error.message && error.message.includes("429")) {
            res.status(429).json({ error: "Traffic High", message: "Server busy. Please try generating just ONE change (Style OR Color)." });
        } else {
            res.status(500).json({ error: "AI Failed", message: "Processing error. Credits refunded." });
        }
    }
});

app.post('/claim-ad-reward', async (req, res) => {
    const { userId } = req.body;
    const user = await getUser(userId);
    if (!user.isAdmin && user.adsWatchedToday >= 5) return res.status(403).json({ error: "Limit" });
    user.credits += 1;
    user.adsWatchedToday += 1;
    await user.save();
    res.json({ success: true, new_balance: user.credits, ads_watched: user.adsWatchedToday });
});

app.get('/balance/:userId', async (req, res) => {
    const user = await getUser(req.params.userId);
    res.json({ credits: user.credits, ads_watched: user.adsWatchedToday, isAdmin: user.isAdmin });
});

app.post('/buy', async (req, res) => {
    const { userId } = req.body;
    const user = await getUser(userId);
    user.credits += 5;
    
    // COMMISSION LOGIC (Simulated)
    if (user.referredBySalonId) {
        const salon = await Salon.findById(user.referredBySalonId);
        if (salon) {
            salon.pendingCommission += 1.00; // $1 commission
            salon.totalEarnings += 1.00;
            await salon.save();
            console.log(`💰 Commission paid to ${salon.name}`);
        }
    }
    
    await user.save();
    res.json({ success: true, new_balance: user.credits });
});

// CLOUD FIX: Listen on the environment port or 3000
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Server Running on port ${PORT}`));