#!/usr/bin/env ruby
# frozen_string_literal: true

# Pick the marketing version for a TestFlight upload, never below the highest
# one already there: TestFlight offers testers the highest version, so a lower
# one never reaches them as an update (build 136 went out as 1.6.4 after 1.7.8).
#
#   AUTO=true:  VERSION if it is above TestFlight's highest, else highest + 1
#               in the last number (1.7.9 -> 1.7.10).
#   otherwise:  VERSION as asked; fails if it is below the highest. The same
#               version is allowed (a new build of it).
#
# Env: VERSION, AUTO, APP_APPLE_ID, and the key settings in asc_token.rb.
# Writes version=... to GITHUB_OUTPUT. If App Store Connect can't be read, it fails.

require "json"
require "net/http"
require "uri"
require_relative "asc_token"

def pick_version(wanted, highest, auto:)
  return wanted if highest.nil?

  order = Gem::Version.new(wanted) <=> Gem::Version.new(highest)
  if auto
    return wanted if order.positive?

    parts = highest.split(".").map(&:to_i)
    parts << 0 while parts.size < 3
    parts[-1] += 1
    return parts.join(".")
  end
  raise ArgumentError, "version #{wanted} is below #{highest}, already on TestFlight" if order.negative?

  wanted
end

def testflight_versions(app_id)
  jwt = asc_token
  uri = URI("https://api.appstoreconnect.apple.com/v1/preReleaseVersions")
  uri.query = URI.encode_www_form(
    "filter[app]" => app_id,
    "filter[platform]" => "IOS",
    "fields[preReleaseVersions]" => "version",
    "limit" => 200
  )
  versions = []
  while uri
    request = Net::HTTP::Get.new(uri, "Authorization" => "Bearer #{jwt}")
    response = Net::HTTP.start(uri.host, uri.port, use_ssl: true) { |http| http.request(request) }
    abort "::error::testflight-version: HTTP #{response.code}" unless response.is_a?(Net::HTTPSuccess)

    page = JSON.parse(response.body)
    versions += page.fetch("data").map { |item| item.dig("attributes", "version") }
    following = page.dig("links", "next")
    uri = following && URI(following)
  end
  versions
end

if $PROGRAM_NAME == __FILE__
  highest = testflight_versions(ENV.fetch("APP_APPLE_ID")).max_by { |version| Gem::Version.new(version) }
  begin
    version = pick_version(ENV.fetch("VERSION"), highest, auto: ENV["AUTO"] == "true")
  rescue ArgumentError => e
    abort "::error::#{e.message}"
  end
  File.write(ENV["GITHUB_OUTPUT"], "version=#{version}\n", mode: "a") if ENV["GITHUB_OUTPUT"]
  puts "::notice::TestFlight version #{version} (highest before: #{highest || 'none'})"
end
