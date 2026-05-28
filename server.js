require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());

// 1. Connect to Aiven PostgreSQL Cloud Database
const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: { rejectUnauthorized: false }
});

pool.connect(async (err, client, release) => {
    if (err) {
        console.error('Database connection failed:', err.stack);
        return;
    }
    console.log('Successfully connected to Aiven PostgreSQL Cloud!');

    // Upgrade the database structure for production
    const setupQueries = `
        -- DROP EXISTING TABLES TO RESET SCHEMA
        DROP TABLE IF EXISTS attendance_logs CASCADE;
        DROP TABLE IF EXISTS students CASCADE;
        DROP TABLE IF EXISTS vehicles CASCADE;

        -- 1. Create Vehicles Table
        CREATE TABLE vehicles (
            vehicle_id SERIAL PRIMARY KEY,
            bus_name VARCHAR(50) NOT NULL
        );

        -- 2. Create Students Table
        CREATE TABLE students (
            student_id SERIAL PRIMARY KEY,
            reg_number VARCHAR(20) UNIQUE NOT NULL,
            student_name VARCHAR(100) NOT NULL,
            pickup_place VARCHAR(255) NOT NULL,
            vehicle_id INTEGER REFERENCES vehicles(vehicle_id)
        );

        -- 3. Create Daily Attendance History Table
        CREATE TABLE attendance_logs (
            log_id SERIAL PRIMARY KEY,
            student_id INTEGER REFERENCES students(student_id),
            record_date DATE NOT NULL DEFAULT CURRENT_DATE,
            is_attending BOOLEAN DEFAULT TRUE,
            last_updated TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (student_id, record_date) 
        );
    `;

    try {
        await client.query(setupQueries);
        console.log('Production database tables are ready!');
        
        // Insert dummy vehicles and students matching the new production schema
        await client.query(`
            INSERT INTO vehicles (bus_name) VALUES ('School Bus A'), ('School Bus B') ON CONFLICT DO NOTHING;
            
            INSERT INTO students (reg_number, student_name, pickup_place, vehicle_id) VALUES 
            ('rb-01', 'Amal Perera', 'Colombo Road Junction', 1), 
            ('rb-02', 'Kamal Silva', 'Kandy Road, Milestone 3', 1), 
            ('rb-03', 'Nimali Fernando', 'High Level Road', 2), 
            ('rb-04', 'Sunil Shantha', 'Galle Road, City Center', 2)
            ON CONFLICT DO NOTHING;
        `);
        console.log('Dummy data inserted successfully!');
    } catch (dbErr) {
        console.error('Error setting up tables:', dbErr);
    } finally {
        release();
    }
});

// --- API ENDPOINTS ---

// 1. API Endpoint: Driver fetches roster and attendance history
app.get('/api/driver/bus-attendance', async (req, res) => {
    const { vehicle_id, date } = req.query;
    if (!vehicle_id || !date) return res.status(400).json({ error: 'Missing parameters' });

    const query = `
        SELECT 
            s.student_id, s.reg_number, s.student_name, s.pickup_place, s.vehicle_id,
            COALESCE(al.is_attending, true) AS is_attending, -- Defaults to TRUE (coming)
            COALESCE(al.record_date, $1::DATE) AS record_date
        FROM students s
        LEFT JOIN attendance_logs al 
            ON s.student_id = al.student_id AND al.record_date = $1
        WHERE s.vehicle_id = $2
        ORDER BY s.student_name ASC;
    `;

    try {
        const result = await pool.query(query, [date, vehicle_id]);
        res.status(200).json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'Failed to retrieve attendance roster' });
    }
});

// 2. API Endpoint: Driver registers a new student
app.post('/api/driver/register-student', async (req, res) => {
    const { reg_number, student_name, pickup_place, vehicle_id } = req.body;
    const query = `INSERT INTO students (reg_number, student_name, pickup_place, vehicle_id) VALUES ($1, $2, $3, $4) RETURNING *;`;

    try {
        const result = await pool.query(query, [reg_number, student_name, pickup_place, vehicle_id]);
        res.status(201).json({ message: 'Student registered', student: result.rows[0] });
    } catch (err) {
        if (err.code === '23505') return res.status(400).json({ error: 'Registration number already exists.' });
        res.status(500).json({ error: 'Failed to register student' });
    }
});

// 3. API Endpoint: Student marks themselves ABSENT
app.post('/api/student/mark-absent', async (req, res) => {
    const { reg_number } = req.body;
    try {
        const studentQuery = await pool.query('SELECT student_id FROM students WHERE reg_number = $1', [reg_number]);
        if (studentQuery.rows.length === 0) return res.status(404).json({ error: 'Invalid Registration Number' });
        
        const studentId = studentQuery.rows[0].student_id;
        const absentQuery = `
            INSERT INTO attendance_logs (student_id, is_attending, record_date, last_updated) 
            VALUES ($1, false, CURRENT_DATE, CURRENT_TIMESTAMP) 
            ON CONFLICT (student_id, record_date) 
            DO UPDATE SET is_attending = false, last_updated = CURRENT_TIMESTAMP;
        `;
        
        await pool.query(absentQuery, [studentId]);
        res.status(200).json({ message: 'Successfully marked absent for today' });
    } catch (err) {
        res.status(500).json({ error: 'Failed to update attendance' });
    }
});

// Start Server
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`OptiBus Backend running on port ${PORT}`));