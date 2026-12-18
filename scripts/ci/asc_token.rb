# frozen_string_literal: true

# App Store Connect API token (ES256 JWT), shared by the scripts in this folder.
# Env: ASC_KEY_PATH (.p8), APP_STORE_CONNECT_API_KEY_ID, APP_STORE_CONNECT_ISSUER_ID.

require "base64"
require "json"
require "openssl"

def b64url(data)
  Base64.urlsafe_encode64(data, padding: false)
end

# OpenSSL returns a DER signature, JOSE wants raw r||s.
def asc_token
  header = { alg: "ES256", kid: ENV.fetch("APP_STORE_CONNECT_API_KEY_ID"), typ: "JWT" }
  now = Time.now.to_i
  claims = { iss: ENV.fetch("APP_STORE_CONNECT_ISSUER_ID"), iat: now, exp: now + 600, aud: "appstoreconnect-v1" }
  input = "#{b64url(header.to_json)}.#{b64url(claims.to_json)}"
  key = OpenSSL::PKey::EC.new(File.read(ENV.fetch("ASC_KEY_PATH")))
  der = key.sign(OpenSSL::Digest.new("SHA256"), input)
  r, s = OpenSSL::ASN1.decode(der).value.map { |n| n.value.to_s(2).rjust(32, "\0") }
  "#{input}.#{b64url(r + s)}"
end
