import { OAuth2Client } from "google-auth-library";
import { User } from "../models/User.js";
import { generateToken } from "../utils/generateToken.js";
import { setAuthCookie } from "../utils/cookieHelpers.js";

const client = new OAuth2Client(process.env.GOOGLE_CLIENT_ID);

export const googleAuthController = async (req, res) => {
  try {
    const { credential } = req.body;

    if (!credential || typeof credential !== "string") {
      return res.status(400).json({ message: "No credential or token provided" });
    }

    let email = null;
    let name = null;
    let picture = "";
    let emailVerified = false;

    // Verify JWT ID token using OAuth2Client when configured, or fall back to Google's userinfo endpoint
    try {
      if (!process.env.GOOGLE_CLIENT_ID) {
        throw new Error("GOOGLE_CLIENT_ID not configured for ID token verification");
      }
      const ticket = await client.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();
      email = payload?.email;
      name = payload?.name;
      picture = payload?.picture || "";
      emailVerified = Boolean(payload?.email_verified);
    } catch (idTokenErr) {
      // Fallback: verify via Google userinfo endpoint if credential is an OAuth access token
      const userInfoRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${credential}` },
      });
      if (!userInfoRes.ok) {
        return res.status(401).json({ message: "Invalid or expired Google credential" });
      }
      const userInfoData = await userInfoRes.json();
      email = userInfoData?.email;
      name = userInfoData?.name || userInfoData?.given_name || "Google User";
      picture = userInfoData?.picture || "";
      emailVerified = Boolean(userInfoData?.email_verified);
    }

    if (!email || !emailVerified) {
      return res.status(401).json({ message: "Unable to retrieve verified email from Google" });
    }

    let user = await User.findOne({ email });

    if (!user) {
      user = await User.create({
        name,
        email,
        avatar: picture,
        googleUser: true,
        password: undefined,
      });
    } else {
      let needsSave = false;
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
    res.status(500).json({ message: "Google auth failed", error: err.message });
  }
};
