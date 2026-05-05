// @ts-nocheck
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Pool } from 'pg';

const pool = new Pool({
  host: 'localhost',
  port: 5432,
  database: 'openfranchise',
  user: 'postgres',
  password: 'larissa',
});

describe('Database connection', () => {
  
  afterAll(async () => {
    await pool.end();
  });

  it('should connect to PostgreSQL', async () => {
    const result = await pool.query('SELECT 1 as test');
    expect(result.rows[0].test).toBe(1);
  });

  it('should have franchisors table', async () => {
    const result = await pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'franchisors'
      ) as exists
    `);
    expect(result.rows[0].exists).toBe(true);
  });

  it('should have leads table', async () => {
    const result = await pool.query(`
      SELECT EXISTS (
        SELECT FROM information_schema.tables 
        WHERE table_name = 'leads'
      ) as exists
    `);
    expect(result.rows[0].exists).toBe(true);
  });
});