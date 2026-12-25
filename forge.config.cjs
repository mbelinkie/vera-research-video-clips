module.exports = {
  packagerConfig: {
    name: "VERA",
    icon: "dist/desktop/vera.icns",
    executableName: "research-video-clips",
    appBundleId: "com.researchvideoclips.desktop",
    appCategoryType: "public.app-category.productivity",
    asar: true,
    osxSign: false,
    extendInfo: {
      CFBundleDisplayName: "VERA",
      NSAppTransportSecurity: {
        NSAllowsArbitraryLoads: false,
        NSAllowsLocalNetworking: true,
      },
    },
    protocols: [
      {
        name: "Research Video Clips authentication callback",
        schemes: ["research-video-clips"],
      },
    ],
    // The hosted renderer is never part of the native package, even after a web build.
    ignore: [/^\/(?!dist(?:\/|$)|package\.json$).+/, /^\/dist\/web(?:\/|$)/],
  },
  makers: [],
};
