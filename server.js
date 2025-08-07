// backend/server.js

const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const bcrypt = require("bcrypt"); // Added for password hashing
const {
  JsonRpcProvider,
  Contract,
  Interface,
  formatEther,
  formatUnits,
} = require("ethers");

const app = express();
const corsOptions = {
  // IMPORTANT: If your frontend runs on a different port, change it here. e.g., 'http://localhost:3002'
  origin: "https://crypto-wallet-backend-8nr9.vercel.app/",
  methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
  allowedHeaders: ["Content-Type"],
};
app.use(cors(corsOptions));
app.use(express.json());

// --- Using your DB Connection String ---
mongoose.connect("mongodb+srv://tejasvisgaonkar:eMq3mDJBUyikGmEt@cluster0.79yrckm.mongodb.net/Web3", {
  useNewUrlParser: true,
  useUnifiedTopology: true,
}).then(() => console.log("✅ MongoDB connected successfully."))
  .catch(err => console.error("❌ MongoDB connection error:", err));

// --- FEATURE ADDED: Wallet Schema now includes a passwordHash ---
const walletSchema = new mongoose.Schema({
  name: { type: String, unique: true, required: true, lowercase: true },
  address: { type: String, required: true },
  privateKey: { type: String, required: true },
  mnemonic: { type: String, required: true },
  passwordHash: { type: String, required: true }, // <-- ADDED
});

// Using a new collection name "TxLog" to match friend's code structure
const txLogSchema = new mongoose.Schema({
  hash: { type: String, unique: true, required: true },
  from: { type: String, lowercase: true, index: true },
  to: { type: String, lowercase: true, index: true },
  amount: String,
  tokenName: String, // Renamed from 'token' for clarity
  blockNumber: Number,
  timestamp: Date,
});

const contactSchema = new mongoose.Schema({
  walletAddress: { type: String, required: true, index: true },
  contactName: { type: String, required: true },
  contactAddress: { type: String, required: true },
});

const Wallet = mongoose.model("Wallet", walletSchema);
const TxLog = mongoose.model("TxLog", txLogSchema); // Using the new name
const Contact = mongoose.model("Contact", contactSchema);

const provider = new JsonRpcProvider("https://bsc-testnet-dataseed.bnbchain.org");
const TOKEN_ADDRESSES = {
  USDT: "0x787A697324dbA4AB965C58CD33c13ff5eeA6295F",
  USDC: "0x342e3aA1248AB77E319e3331C6fD3f1F2d4B36B1",
};
const ERC20_ABI = [ "event Transfer(address indexed from, address indexed to, uint256 value)", "function decimals() view returns (uint8)" ];
const erc20Interface = new Interface(ERC20_ABI);

/* ---------- API ENDPOINTS ---------- */

// --- FEATURE ADDED: Create/Import Wallet now handles passwords ---
app.post("/api/wallet", async (req, res) => {
    try {
        const { name, address, privateKey, mnemonic, password } = req.body;
        if (!name?.trim() || !password?.trim()) {
            return res.status(400).json({ error: "Name and password are required" });
        }
        const passwordHash = await bcrypt.hash(password, 12);
        await new Wallet({ name, address, privateKey, mnemonic, passwordHash }).save();
        res.status(201).json({ message: "Wallet saved successfully!" });
    } catch (err) {
        if (err.code === 11000) return res.status(409).json({ error: "A wallet with this name already exists." });
        res.status(500).json({ error: "Server error during wallet creation" });
    }
});

// --- FEATURE ADDED: Access Wallet (Login) requires password verification ---
// This is now a POST request to handle the password in the body.
app.post("/api/wallet/:name", async (req, res) => {
    try {
        const { name } = req.params;
        const { password } = req.body;
        const wallet = await Wallet.findOne({ name: name.toLowerCase() });
        if (!wallet) return res.status(404).json({ error: "Wallet not found" });

        const isPasswordCorrect = await bcrypt.compare(password, wallet.passwordHash);
        if (!isPasswordCorrect) return res.status(401).json({ error: "Invalid password" });
        
        // Return wallet data but exclude the hash. Include the plain password
        // so the frontend can use it for the "Reveal Secrets" feature.
        const { passwordHash, ...walletData } = wallet.toObject();
        res.json({ ...walletData, password });
    } catch (err) {
        res.status(500).json({ error: "Server error while accessing wallet" });
    }
});

// --- FEATURE ADDED: Password Reset Endpoint ---
app.put("/api/wallet/reset-password", async (req, res) => {
    try {
        const { name, mnemonic, newPassword } = req.body;
        const wallet = await Wallet.findOne({ name: name.toLowerCase() });
        if (!wallet) return res.status(404).json({ error: "Wallet not found." });
        if (wallet.mnemonic.trim() !== mnemonic.trim()) return res.status(401).json({ error: "The provided Mnemonic Phrase is incorrect." });

        const newPasswordHash = await bcrypt.hash(newPassword, 12);
        wallet.passwordHash = newPasswordHash;
        await wallet.save();
        res.status(200).json({ message: "Password reset successfully. You can now log in." });
    } catch (err) {
        res.status(500).json({ error: "An internal server error occurred." });
    }
});

// --- Transaction logging endpoint (Updated for new schema) ---
app.post("/api/tx/:hash", async (req, res) => {
    try {
        const { hash } = req.params;
        if (await TxLog.findOne({ hash })) return res.status(200).json({ message: "Tx already logged." });

        const receipt = await provider.getTransactionReceipt(hash);
        if (!receipt) return res.status(404).json({ error: "Transaction not yet mined" });

        const block = await provider.getBlock(receipt.blockNumber);
        const tx = await provider.getTransaction(hash);
        
        let amountStr = "0", tokenName = "", actualTo = receipt.to; 
        if (tx.data === "0x") {
            amountStr = formatEther(tx.value);
            tokenName = "BNB";
        } else {
            const transferEventTopic = erc20Interface.getEvent("Transfer").topicHash;
            const tokenLog = receipt.logs.find(log => log.topics[0] === transferEventTopic);
            if (tokenLog) {
                const parsedLog = erc20Interface.parseLog(tokenLog);
                actualTo = parsedLog.args.to;
                const tokenContract = new Contract(tokenLog.address, ["function decimals() view returns (uint8)"], provider);
                amountStr = formatUnits(parsedLog.args.value, await tokenContract.decimals());
                if (tokenLog.address.toLowerCase() === TOKEN_ADDRESSES.USDT.toLowerCase()) tokenName = "USDT";
                else if (tokenLog.address.toLowerCase() === TOKEN_ADDRESSES.USDC.toLowerCase()) tokenName = "USDC";
                else tokenName = "Unknown";
            } else { tokenName = "N/A"; }
        }
        const logData = { hash: receipt.hash, from: receipt.from.toLowerCase(), to: (actualTo || receipt.to).toLowerCase(), blockNumber: receipt.blockNumber, amount: amountStr, tokenName: tokenName, timestamp: new Date(block.timestamp * 1000) };
        await new TxLog(logData).save();
        res.status(201).json(logData);
    } catch (err) {
        res.status(500).json({ error: "Server error logging transaction" });
    }
});

// --- History endpoint now points to the new collection ---
app.get("/api/history/:address", async (req, res) => {
  try {
    const { address } = req.params;
    const transactions = await TxLog.find({ $or: [{ from: address.toLowerCase() }, { to: address.toLowerCase() }] }).sort({ timestamp: -1 });
    res.json(transactions);
  } catch (error) { res.status(500).json({ error: "Failed to fetch history" }); }
});

// --- Contacts endpoints remain the same ---
app.get("/api/contacts/:walletAddress", async (req, res) => {
  try {
    const contacts = await Contact.find({ walletAddress: req.params.walletAddress });
    res.json(contacts);
  } catch (err) { res.status(500).json({ error: "Failed to fetch contacts." }); }
});
app.post("/api/contacts", async (req, res) => {
  try {
    const newContact = new Contact(req.body);
    await newContact.save();
    res.status(201).json(newContact);
  } catch (err) { res.status(500).json({ error: "Failed to save contact." }); }
});
app.delete("/api/contacts/:contactId", async (req, res) => {
  try {
    await Contact.findByIdAndDelete(req.params.contactId);
    res.status(200).json({ message: "Contact deleted." });
  } catch (err) { res.status(500).json({ error: "Failed to delete contact." }); }
});

const PORT = 5001;
app.listen(PORT, () => console.log(`🚀 Server running on http://localhost:${PORT}`));