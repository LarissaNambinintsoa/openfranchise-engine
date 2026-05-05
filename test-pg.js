const { Client } = require('pg');
const client = new Client({
  user: 'postgres',
  password: 'larissa',
  host: 'localhost',
  port: 5432,
  database: 'openfranchise'
});
client.connect()
  .then(() => console.log('✅ Connecté à PostgreSQL'))
  .catch(err => console.log('❌ Erreur:', err.message))
  .finally(() => client.end());
