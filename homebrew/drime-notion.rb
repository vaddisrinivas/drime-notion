class DrimeNotion < Formula
  desc "Migrate, back up and sync Notion pages and databases to Drime Pages"
  homepage "https://github.com/vaddisrinivas/drime-notion"
  # Installs the npm tarball (JavaScript only, zero runtime dependencies).
  # After `npm publish`, refresh version + sha256 with:
  #   curl -sL https://registry.npmjs.org/drime-notion/-/drime-notion-X.Y.Z.tgz | shasum -a 256
  url "https://registry.npmjs.org/drime-notion/-/drime-notion-0.1.0.tgz"
  sha256 "0000000000000000000000000000000000000000000000000000000000000000"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink libexec.glob("bin/*")
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/drime-notion version")
    assert_match "Notion <-> Drime Pages interop", shell_output("#{bin}/drime-notion --help")
    # Config problems must fail loudly and without leaking secrets.
    output = shell_output("#{bin}/drime-notion doctor --json 2>&1", 1)
    assert_match "DRIME_API_TOKEN not set", output
  end
end
