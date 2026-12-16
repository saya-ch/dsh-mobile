Disposable local TLS test fixture

Asset: background-live-test-server.p12
Alias: background-live-test-server
PKCS12 store password and private key password: dsh-mobile-test-only

This self-signed test CA/server identity was generated with the Android Studio JBR keytool. It has BasicConstraints CA:true, a 127.0.0.1 IP subjectAltName, and validity starts on 2025-01-01 and expires in 2036. The private key exists only so the HTTPS loopback instrumentation fixture can run a real TLS server; it is not copied from, or usable as, any user credential. Never reuse it outside the isolated Android test fixture.
