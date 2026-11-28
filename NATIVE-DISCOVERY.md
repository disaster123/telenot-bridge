# Native complex 400 discovery

Implementation sequence: AP1 reference baseline; AP2 typed records/read-only queries;
AP3 shared wire arbitration; AP4 occupancy; AP5 correlated names; AP6 cyclic state;
AP7 MQTT contract; AP8 reconnect/retained lifecycle; AP9 automatic integration/config;
AP10 transport/race regression tests; AP11 operator documentation.

Protocol reference: https://github.com/carhensi/telenot-esp-bridge at
694742d1bbbedefaa666b26161ed5a92ae17d955. Public reference telegrams in
`tests/fixtures/gms.json` are transcribed from its protocol reference tests; synthetic
frames are separately constructed in tests. No private captures are included.

Native discovery is opt-in. Legacy static sensors, controls, alarm topics and virtual
night mode remain supported throughout migration. No hardware verification is claimed.
