require("dotenv").config();
const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { MongoClient } = require("mongodb");

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.urlencoded({ extended: true }));

let db = null;
let usersCol = null;

// Remove códigos/tags de cor (<color=...>, <#RRGGBB>, [RRGGBB])
function stripColorTags(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/<color[^>]*>|<\/color>/gi, "")
    .replace(/<#[0-9a-fA-F]{3,8}>/g, "")
    .replace(/\[[0-9a-fA-F]{6,8}\]/g, "")
    .trim();
}

// Nome padrão limpo quando não há nick definido ou quando o jogador tenta usar cor fora do /setnick
function sanitizePlayerSelfNick(rawName) {
  const clean = stripColorTags(rawName);
  return clean.length > 0 ? clean : "player-trice";
}

function generateStumbleId() {
  return crypto.randomBytes(6).toString("hex").toUpperCase();
}

async function connectDB() {
  const uri = process.env.mongoUri;
  if (!uri) {
    throw new Error("Variável mongoUri não definida no ambiente.");
  }
  const client = new MongoClient(uri);
  await client.connect();
  db = client.db("StumbleCash64");
  usersCol = db.collection("Users");
  console.log("[MongoDB] Conectado ao banco StumbleCash64 (Users)");
}

async function loginOrCreateUser(payload) {
  const deviceId =
    payload.DeviceId ||
    payload.deviceId ||
    `dev_${crypto.randomBytes(8).toString("hex")}`;

  let user = await usersCol.findOne({ deviceId });

  if (!user) {
    const stumbleId = generateStumbleId();
    user = {
      deviceId,
      stumbleId,
      username: "player-trice",
      nick: "player-trice",
      nickSetByAdmin: false,
      country: payload.Country || "BR",
      trophies: 0,
      crowns: 0,
      gems: 1000,
      coins: 5000,
      banned: false,
      version: process.env.version || "0.37",
      createdAt: new Date()
    };
    await usersCol.insertOne(user);
    return user;
  }

  // Só mantém cor se tiver sido definida pelo /setnick do Discord (nickSetByAdmin === true)
  const currentName = user.username || user.nick || "";
  const resolvedName = user.nickSetByAdmin
    ? (currentName.trim() || "player-trice")
    : sanitizePlayerSelfNick(currentName);

  if (user.username !== resolvedName || user.nick !== resolvedName) {
    await usersCol.updateOne(
      { _id: user._id },
      { $set: { username: resolvedName, nick: resolvedName } }
    );
    user.username = resolvedName;
    user.nick = resolvedName;
  }

  return user;
}

async function updateNickname({ stumbleId, deviceId, username }) {
  const query = stumbleId ? { stumbleId } : { deviceId };
  const existing = await usersCol.findOne(query);
  if (!existing) return null;

  // Jogador normal pelo jogo não pode colocar cor
  const cleanName = sanitizePlayerSelfNick(username);

  const updated = await usersCol.findOneAndUpdate(
    query,
    {
      $set: {
        username: cleanName,
        nick: cleanName,
        nickSetByAdmin: false
      }
    },
    { returnDocument: "after" }
  );
  return updated;
}

async function setNickByStumbleId(stumbleId, nickFromBot) {
  // Apenas o /setnick do bot permite tags/códigos de cor
  const finalNick = (nickFromBot || "").trim() || "player-trice";
  return await usersCol.findOneAndUpdate(
    { stumbleId },
    {
      $set: {
        username: finalNick,
        nick: finalNick,
        nickSetByAdmin: true
      }
    },
    { returnDocument: "after" }
  );
}

async function banByStumbleId(stumbleId, banned = true) {
  return await usersCol.findOneAndUpdate(
    { stumbleId },
    { $set: { banned: Boolean(banned) } },
    { returnDocument: "after" }
  );
}

function getSharedConfig() {
  const sharedPath = path.join(__dirname, "shared.json");
  if (fs.existsSync(sharedPath)) {
    try {
      return JSON.parse(fs.readFileSync(sharedPath, "utf8"));
    } catch (_) {}
  }
  return {
    SharedVersion: process.env.SharedVersion || "LIVE",
    Version: process.env.version || "0.37"
  };
}

app.get("/", (req, res) => {
  res.status(200).send("Backend 0.37 Online");
});

app.get("/shared", (req, res) => {
  res.status(200).json(getSharedConfig());
});

app.post("/user/login", async (req, res) => {
  try {
    const user = await loginOrCreateUser(req.body || {});
    if (user.banned) {
      return res.status(403).json({ error: "Account banned", banned: true });
    }
    return res.status(200).json({ User: user });
  } catch (err) {
    console.error("[Login Error]", err);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

app.post("/user/updateusername", async (req, res) => {
  try {
    const { stumbleId, deviceId, username } = req.body || {};
    const updated = await updateNickname({ stumbleId, deviceId, username });
    if (!updated) {
      return res.status(404).json({ error: "User not found" });
    }
    return res.status(200).json({ User: updated });
  } catch (err) {
    console.error("[UpdateUsername Error]", err);
    return res.status(500).json({ error: "Internal Server Error" });
  }
});

async function startPrivateAdminBot() {
  let Discord;
  try {
    Discord = require("discord.js");
  } catch (e) {
    console.log("[DiscordBot] Pacote discord.js nao instalado. Rode: npm install discord.js");
    return;
  }

  const {
    Client,
    GatewayIntentBits,
    REST,
    Routes,
    SlashCommandBuilder
  } = Discord;

  const token = process.env.BOT_TOKEN;
  const clientId = process.env.CLIENT_ID;
  const guildId = process.env.GUILD_ID;
  const ownerId = (process.env.OWNER_ID || "").trim();

  if (!token || !clientId || !guildId) {
    console.log("[DiscordBot] BOT_TOKEN, CLIENT_ID ou GUILD_ID ausentes.");
    return;
  }

  const commands = [
    new SlashCommandBuilder()
      .setName("setnick")
      .setDescription("Define nick (permite cor) pelo StumbleId")
      .addStringOption((opt) =>
        opt.setName("stumbleid").setDescription("ID do jogador").setRequired(true)
      )
      .addStringOption((opt) =>
        opt.setName("nick").setDescription("Nick com ou sem cor").setRequired(false)
      ),
    new SlashCommandBuilder()
      .setName("ban")
      .setDescription("Bane ou desbane um jogador pelo StumbleId")
      .addStringOption((opt) =>
        opt.setName("stumbleid").setDescription("ID do jogador").setRequired(true)
      )
      .addBooleanOption((opt) =>
        opt.setName("status").setDescription("true = banir, false = desbanir").setRequired(true)
      )
  ].map((c) => c.toJSON());

  const rest = new REST({ version: "10" }).setToken(token);
  await rest.put(Routes.applicationGuildCommands(clientId, guildId), {
    body: commands
  });

  const client = new Client({ intents: [GatewayIntentBits.Guilds] });

  client.once("ready", () => {
    console.log(`[DiscordBot] Online como ${client.user.tag}`);
  });

  client.on("interactionCreate", async (interaction) => {
    if (!interaction.isChatInputCommand()) return;

    if (ownerId && interaction.user.id !== ownerId) {
      return interaction.reply({
        content: "Sem permissão para usar este comando.",
        ephemeral: true
      });
    }

    if (interaction.commandName === "setnick") {
      const stumbleId = interaction.options.getString("stumbleid", true);
      const nick = interaction.options.getString("nick") || "player-trice";
      const updated = await setNickByStumbleId(stumbleId, nick);
      if (!updated) {
        return interaction.reply({ content: `Jogador \`${stumbleId}\` não encontrado.`, ephemeral: true });
      }
      return interaction.reply({
        content: `Nick de \`${stumbleId}\` atualizado para **${updated.username}**.`,
        ephemeral: true
      });
    }

    if (interaction.commandName === "ban") {
      const stumbleId = interaction.options.getString("stumbleid", true);
      const status = interaction.options.getBoolean("status", true);
      const updated = await banByStumbleId(stumbleId, status);
      if (!updated) {
        return interaction.reply({ content: `Jogador \`${stumbleId}\` não encontrado.`, ephemeral: true });
      }
      return interaction.reply({
        content: `Status de banimento de \`${stumbleId}\`: **${status ? "BANIDO" : "DESBANIDO"}**.`,
        ephemeral: true
      });
    }
  });

  await client.login(token);
}

const PORT = process.env.PORT || 80;

async function bootstrap() {
  await connectDB();
  app.listen(PORT, () => {
    console.log(`[Server] Listening on port ${PORT}`);
  });
  await startPrivateAdminBot();
}

module.exports = {
  connectDB,
  loginOrCreateUser,
  updateNickname,
  setNickByStumbleId,
  banByStumbleId,
  getSharedConfig,
  startPrivateAdminBot,
  bootstrap
};

if (require.main === module) {
  bootstrap();
}

  const uri = process.env.mongoUri;
  if (!uri) {
    throw new Error("Variável mongoUri não definida no ambiente.");
  }
  const client = new MongoClient(uri);
  await client.connect();
  db = client.db("StumbleCash64");
  usersCol = db.collection("Users");
  console.log("[MongoDB] Conectado ao banco StumbleCash64 (Users)");
}

async function loginOrCreateUser(payload) {
  const deviceId =
    payload.DeviceId ||
    payload.deviceId ||
    `dev_${crypto.randomBytes(8).toString("hex")}`;

  let user = await usersCol.findOne({ deviceId });

  if (!user) {
    const stumbleId = generateStumbleId();
    user = {
      deviceId,
      stumbleId,
      username: "player-trice",
      nick: "player-trice",
      nickSetByAdmin: false,
      country: payload.Country || "BR",
      trophies: 0,
      crowns: 0,
      gems: 1000,
      coins: 5000,
      banned: false,
      version: process.env.version || "0.37",
      createdAt: new Date()
    };
    await usersCol.insertOne(user);
    return user;
  }

  // Só mantém cor se tiver sido definida pelo /setnick do Discord (nickSetByAdmin === true)
  const currentName = user.username || user.nick || "";
  const resolvedName = user.nickSetByAdmin
    ? (currentName.trim() || "player-trice")
    : sanitizePlayerSelfNick(currentName);

  if (user.username !== resolvedName || user.nick !== resolvedName) {
    await usersCol.updateOne(
      { _id: user._id },
      { $set: { username: resolvedName, nick: resolvedName } }
    );
    user.username = resolvedName;
    user.nick = resolvedName;
  }

  return user;
}

async function updateNickname({ stumbleId, deviceId, username }) {
  const query = stumbleId ? { stumbleId } : { deviceId };
  const existing = await usersCol.findOne(query);
  if (!existing) return null;

  // Jogador normal pelo jogo não pode colocar cor
  const cleanName = sanitizePlayerSelfNick(username);

  const updated = await usersCol.findOneAndUpdate(
    query,
    {
      $set: {
        username: cleanName,
        nick: cleanName,
        nickSetByAdmin: false
      }
    },
    { returnDocument: "after" }
  );
  return updated;
}

async function setNickByStumbleId(stumbleId, nickFromBot) {
  // Apenas o /setnick do bot permite tags/códigos de cor
  const finalNick = (nickFromBot || "").trim() || "player-trice";
  return await usersCol.findOneAndUpdate(
    { stumbleId },
    {
      $set: {
        username: finalNick,
        nick: finalNick,
        nickSetByAdmin: true
      }
    },
    { returnDocument: "after" }
  );
}

async function banByStumbleId(stumbleId, banned = true) {
  return await usersCol.findOneAndUpdate(
    { stumbleId },
    { $set: { banned: Boolean(banned) } },
    { returnDocument: "after" }
  );
}

function getSharedConfig() {
  const sharedPath = path.join(__dirname, "shared.json");
  if (fs.existsSync(sharedPath)) {
    try {
      return JSON.parse(fs.readFileSync(sharedPath, "utf8"));
    } catch (_) {}
  }
  return {
    SharedVersion: process.env.SharedVersion || "LIVE",
    Version: process.env.version || "0.37"
  };
}

app.get("/", (req, res) => {
  res.status(200
