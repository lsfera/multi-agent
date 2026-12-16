CREATE TABLE travellers (name text PRIMARY KEY, home_city text NOT NULL, cabin text NOT NULL);
INSERT INTO travellers VALUES ('Ana', 'Auckland', 'economy'), ('Ben', 'Perth', 'economy');
CREATE TABLE trips (
  request_id text PRIMARY KEY,
  traveller text NOT NULL,
  flight_id text NOT NULL,
  price integer NOT NULL
);
CREATE ROLE trip_desk LOGIN PASSWORD 'trip-desk';
GRANT SELECT ON travellers TO trip_desk;
GRANT SELECT, INSERT ON trips TO trip_desk;
-- For the no-op update that makes a repeated registration answer as the first did.
GRANT UPDATE (request_id) ON trips TO trip_desk;
