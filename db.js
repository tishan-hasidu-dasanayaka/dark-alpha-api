const { Pool } = require("pg");
require("dotenv").config();

const poolConfig = process.env.DATABASE_URL
  ? {
      connectionString: process.env.DATABASE_URL,
      ssl: { rejectUnauthorized: false },
    }
  : {
      host: process.env.DB_HOST || "localhost",
      port: Number(process.env.DB_PORT) || 5432,
      user: process.env.DB_USER || "postgres",
      password: process.env.DB_PASSWORD || "",
      database: process.env.DB_NAME || "dark_alpha_api",
    };

const pool = new Pool(poolConfig);

async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id SERIAL PRIMARY KEY,
      username VARCHAR(60) UNIQUE NOT NULL,
      email VARCHAR(120) UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      role VARCHAR(20) NOT NULL DEFAULT 'user',
      coins INTEGER NOT NULL DEFAULT 50,
      api_key VARCHAR(80) UNIQUE NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS apis (
      id SERIAL PRIMARY KEY,
      name VARCHAR(120) NOT NULL,
      slug VARCHAR(120) UNIQUE NOT NULL,
      category VARCHAR(60) NOT NULL DEFAULT 'General',
      method VARCHAR(10) NOT NULL DEFAULT 'GET',
      endpoint_path VARCHAR(200) NOT NULL,
      target_route VARCHAR(200) NOT NULL,
      version VARCHAR(20) NOT NULL DEFAULT '1.0.0',
      coin_cost INTEGER NOT NULL DEFAULT 1,
      description TEXT DEFAULT '',
      sample_query VARCHAR(300) DEFAULT '',
      query_params JSONB DEFAULT '[]'::jsonb,
      module_folder VARCHAR(120) NOT NULL,
      internal_port INTEGER NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMP DEFAULT NOW(),
      updated_at TIMESTAMP DEFAULT NOW()
    );

    ALTER TABLE apis
    ADD COLUMN IF NOT EXISTS query_params JSONB DEFAULT '[]'::jsonb;

    CREATE TABLE IF NOT EXISTS usage_logs (
      id SERIAL PRIMARY KEY,
      user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
      api_id INTEGER REFERENCES apis(id) ON DELETE SET NULL,
      coins_deducted INTEGER NOT NULL DEFAULT 0,
      status_code INTEGER NOT NULL DEFAULT 200,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
  console.log("✅ PostgreSQL tables verified / initialized.");
}

module.exports = { pool, initDB };