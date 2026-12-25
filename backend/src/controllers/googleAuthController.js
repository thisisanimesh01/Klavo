import { OAuth2Client } from "google-auth-library";
import { User } from "../models/User.js";
import { generateToken } from "../utils/generateToken.js";
import { setAuthCookie } from "../utils/cookieHelpers.js";

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

export const googleAuthController = async (req, res) => {
  try {
    const { credential } = req.body;
    const expectedClientId = process.env.GOOGLE_CLIENT_ID;

    if (!expectedClientId) {
      return res.status(503).json({ message: "Google OAuth is not configured on the server" });
    }

    if (!credential || typeof credential !== "string") {
      return res.status(400).json({ message: "No credential or token provided" });
    }

    let googleSub = null;
    let email = null;
    let name = null;
    let picture = "";
    let emailVerified = false;

    const isJwt = credential.split(".").length === 3;

    if (isJwt) {
      // Verify Google ID token with strict audience & issuer validation
      try {
        const ticket = await client.verifyIdToken({
          idToken: credential,
          audience: expectedClientId,
        });
        const payload = ticket.getPayload();
        const validIssuer =
          payload?.iss === "accounts.google.com" || payload?.iss === "https://accounts.google.com";
        if (!payload || !validIssuer || !payload.sub) {
          return res.status(401).json({ message: "Invalid Google ID token claims" });
        }
        googleSub = payload.sub;
        email = payload.email?.toLowerCase().trim() || null;
        name = payload.name || payload.given_name || "Google User";
        picture = payload.picture || "";
        emailVerified = payload.email_verified === true;
      } catch {
        return res.status(401).json({ message: "Invalid or expired Google ID token" });
      }
    } else {
      // Access-token flow: strictly verify audience (aud/azp) via Google tokeninfo before trusting profile
      const tokenInfoRes = await fetch(
        `https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(credential)}`
      );
      if (!tokenInfoRes.ok) {
        return res.status(401).json({ message: "Invalid or expired Google access token" });
      }
      const tokenInfo = await tokenInfoRes.json();
      const audMatches = tokenInfo?.aud === expectedClientId || tokenInfo?.azp === expectedClientId;
      if (!audMatches || !tokenInfo?.sub) {
        return res.status(401).json({ message: "Google token audience mismatch" });
      }

      const userInfoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${credential}` },
      });
      if (!userInfoRes.ok) {
        return res.status(401).json({ message: "Unable to fetch verified Google profile" });
      }
      const userInfoData = await userInfoRes.json();
      if (userInfoData?.sub && userInfoData.sub !== tokenInfo.sub) {
        return res.status(401).json({ message: "Google identity mismatch" });
      }

      googleSub = tokenInfo.sub;
      email = (userInfoData?.email || tokenInfo?.email)?.toLowerCase().trim() || null;
      name = userInfoData?.name || userInfoData?.given_name || "Google User";
      picture = userInfoData?.picture || "";
      emailVerified =
        userInfoData?.email_verified === true || tokenInfo?.email_verified === "true";
    }

    if (!email || !emailVerified || !googleSub) {
      return res.status(401).json({ message: "Unable to retrieve verified email from Google" });
    }

    // Prefer lookup by stable verified provider subject ID, then safe verified-email linking
    let user = await User.findOne({ googleId: googleSub });
    if (!user) {
      user = await User.findOne({ email });
      if (user && user.googleId && user.googleId !== googleSub) {
        return res.status(403).json({ message: "Account is already linked to a different Google identity" });
      }
    }

    if (!user) {
      user = await User.create({
        name,
        email,
        avatar: picture,
        googleUser: true,
        googleId: googleSub,
        password: undefined,
      });
    } else {
      let needsSave = false;
      if (!user.googleId) {
        user.googleId = googleSub;
        needsSave = true;
      }
      if (!user.avatar && picture) {
        user.avatar = picture;
        needsSave = true;
      }
      if (!user.googleUser) {
        user.googleUser = true;
        needsSave = true;
      }
      if (needsSave) {
        await user.save();
      }
    }

    const token = generateToken(user._id);
    setAuthCookie(res, token);

    return res.json({
      user: {
        _id: user._id,
        email: user.email,
        name: user.name,
        avatar: user.avatar,
        onboarding: user.onboarding,
      },
      token,
    });
  } catch (err) {
    console.error("Google Login Error:", err.message);
    res.status(500).json({ message: "Google authentication failed" });
  }
};
