# frozen_string_literal: true

# ruby scripts/ci/testflight-version_test.rb (no network)
require_relative "testflight-version"

def check(expected, actual)
  abort "expected #{expected.inspect}, got #{actual.inspect}" unless expected == actual
end

def refused?(wanted, highest)
  pick_version(wanted, highest, auto: false)
  false
rescue ArgumentError
  true
end

check "1.7.9", pick_version("1.6.4", "1.7.8", auto: true) # build 136's mistake
check "1.7.10", pick_version("1.7.9", "1.7.9", auto: true)
check "1.7.11", pick_version("1.7.9", "1.7.10", auto: true) # numbers, not text
check "1.8.0", pick_version("1.8.0", "1.7.9", auto: true)
check "1.8.1", pick_version("1.7.9", "1.8", auto: true)
check "1.0.0", pick_version("1.0.0", nil, auto: true)
check true, refused?("1.6.4", "1.7.8")
check true, refused?("1.7.9", "1.7.10")
check "1.7.9", pick_version("1.7.9", "1.7.9", auto: false)
check "1.7.10", pick_version("1.7.10", "1.7.9", auto: false)
puts "testflight-version: OK"
