const express = require('express');
const admin = require('firebase-admin');
const { google } = require('googleapis');
const { RtcTokenBuilder, RtcRole } = require('agora-access-token');
require('dotenv').config();

// Initialize Firebase Admin
const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
admin.initializeApp({
  credential: admin.credential.cert(serviceAccount)
});

const db = admin.firestore();
const app = express();
app.use(express.json());

// Health check endpoint
app.get('/', (req, res) => {
  res.json({ 
    status: 'ok', 
    service: 'Opanbaux Server - Blue Tick & Tips Verification',
    timestamp: new Date().toISOString(),
    endpoints: {
      health: '/',
      agoraToken: '/agora-token',
      googlePlayWebhook: '/google-play-webhook',
      verifyPurchase: '/verify-purchase',
      verifyTip: '/verify-tip'
    }
  });
});

// Agora token generation endpoint
app.post('/agora-token', async (req, res) => {
  try {
    const { channelName, uid } = req.body;
    
    if (!channelName) {
      return res.status(400).json({ error: 'Channel name is required' });
    }

    const appId = process.env.AGORA_APP_ID || 'e7f6e9aeecf14b2ba10e3f40be9f56e7';
    const appCertificate = process.env.AGORA_APP_CERTIFICATE;
    
    if (!appCertificate) {
      return res.status(500).json({ error: 'Agora certificate not configured' });
    }

    const userUid = uid || 0;
    const role = RtcRole.PUBLISHER;
    const expirationTimeInSeconds = 3600;
    const currentTimestamp = Math.floor(Date.now() / 1000);
    const privilegeExpiredTs = currentTimestamp + expirationTimeInSeconds;

    const token = RtcTokenBuilder.buildTokenWithUid(
      appId,
      appCertificate,
      channelName,
      userUid,
      role,
      privilegeExpiredTs
    );

    console.log(`🎥 Generated Agora token for channel: ${channelName}`);

    res.json({
      token: token,
      appId: appId,
      channelName: channelName,
      uid: userUid,
      expiresAt: privilegeExpiredTs
    });
  } catch (error) {
    console.error('❌ Error generating Agora token:', error);
    res.status(500).json({ error: 'Failed to generate token' });
  }
});

// Manual purchase verification endpoint (for blue tick)
app.post('/verify-purchase', async (req, res) => {
  try {
    const { userId, productId, purchaseToken } = req.body;

    if (!userId || !productId || !purchaseToken) {
      return res.status(400).json({ 
        error: 'Missing required fields: userId, productId, purchaseToken' 
      });
    }

    console.log(`🔍 Verifying purchase for user: ${userId}`);

    // Initialize Google Play API
    const auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT),
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    });

    const authClient = await auth.getClient();
    const androidPublisher = google.androidpublisher({
      version: 'v3',
      auth: authClient,
    });

    // Verify subscription purchase
    const purchase = await androidPublisher.purchases.subscriptions.get({
      packageName: process.env.PACKAGE_NAME || 'com.opanbaux.app',
      subscriptionId: productId,
      token: purchaseToken,
    });

    const purchaseData = purchase.data;
    const expiryTimeMillis = parseInt(purchaseData.expiryTimeMillis);
    const startTimeMillis = parseInt(purchaseData.startTimeMillis);
    const isActive = expiryTimeMillis > Date.now();

    console.log(`✅ Purchase verified. Active: ${isActive}, Expiry: ${new Date(expiryTimeMillis)}`);

    if (isActive) {
      // Update user verification status
      await db.collection('users').doc(userId).update({
        isVerified: true,
        hasActiveSubscription: true,
        subscriptionExpiryDate: expiryTimeMillis,
        subscriptionStartDate: startTimeMillis,
        verificationType: 'premium',
        subscriptionId: purchaseToken,
        verificationDate: Date.now(),
        subscriptionStatus: 'active',
        pendingVerification: false,
      });

      // Log purchase
      await db.collection('purchase_logs').add({
        userId: userId,
        productId: productId,
        purchaseToken: purchaseToken,
        transactionDate: Date.now(),
        expiryDate: expiryTimeMillis,
        status: 'verified',
        platform: 'android',
        verificationMethod: 'manual',
      });

      console.log(`✅ Blue tick activated for user: ${userId}`);

      res.json({
        success: true,
        verified: true,
        expiryDate: expiryTimeMillis,
        message: 'Purchase verified and blue tick activated'
      });
    } else {
      res.json({
        success: false,
        verified: false,
        message: 'Subscription expired'
      });
    }
  } catch (error) {
    console.error('❌ Error verifying purchase:', error);
    res.status(500).json({ 
      error: 'Failed to verify purchase',
      details: error.message 
    });
  }
});

// Manual tip verification endpoint
app.post('/verify-tip', async (req, res) => {
  try {
    const { userId, productId, purchaseToken, tipAmount, recipientId } = req.body;

    if (!userId || !productId || !purchaseToken || !tipAmount || !recipientId) {
      return res.status(400).json({ 
        error: 'Missing required fields: userId, productId, purchaseToken, tipAmount, recipientId' 
      });
    }

    console.log(`💰 Verifying tip: ${tipAmount} from ${userId} to ${recipientId}`);

    // Initialize Google Play API
    const auth = new google.auth.GoogleAuth({
      credentials: JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT),
      scopes: ['https://www.googleapis.com/auth/androidpublisher'],
    });

    const authClient = await auth.getClient();
    const androidPublisher = google.androidpublisher({
      version: 'v3',
      auth: authClient,
    });

    // Verify one-time product purchase
    const purchase = await androidPublisher.purchases.products.get({
      packageName: process.env.PACKAGE_NAME || 'com.opanbaux.app',
      productId: productId,
      token: purchaseToken,
    });

    const purchaseData = purchase.data;
    const purchaseState = purchaseData.purchaseState; // 0 = purchased, 1 = canceled
    const consumptionState = purchaseData.consumptionState; // 0 = yet to be consumed, 1 = consumed

    console.log(`✅ Tip verified. State: ${purchaseState}, Consumed: ${consumptionState}`);

    if (purchaseState === 0) {
      // Calculate platform fee (10%)
      const platformFee = tipAmount * 0.10;
      const creatorAmount = tipAmount * 0.90;

      // Update recipient's balance
      const recipientRef = db.collection('users').doc(recipientId);
      await db.runTransaction(async (transaction) => {
        const recipientDoc = await transaction.get(recipientRef);
        const currentBalance = recipientDoc.data()?.balance || 0;
        const currentTotalEarnings = recipientDoc.data()?.totalEarnings || 0;

        transaction.update(recipientRef, {
          balance: currentBalance + creatorAmount,
          totalEarnings: currentTotalEarnings + creatorAmount,
          lastTipReceived: Date.now(),
        });
      });

      // Log tip transaction
      await db.collection('tip_transactions').add({
        senderId: userId,
        recipientId: recipientId,
        amount: tipAmount,
        creatorAmount: creatorAmount,
        platformFee: platformFee,
        productId: productId,
        purchaseToken: purchaseToken,
        timestamp: Date.now(),
        status: 'completed',
        platform: 'android',
        verificationMethod: 'server',
      });

      // Consume the purchase
      await androidPublisher.purchases.products.consume({
        packageName: process.env.PACKAGE_NAME || 'com.opanbaux.app',
        productId: productId,
        token: purchaseToken,
      });

      console.log(`✅ Tip processed: $${creatorAmount.toFixed(2)} to ${recipientId}`);

      res.json({
        success: true,
        verified: true,
        tipAmount: tipAmount,
        creatorAmount: creatorAmount,
        platformFee: platformFee,
        message: 'Tip verified and processed'
      });
    } else {
      res.json({
        success: false,
        verified: false,
        message: 'Purchase was canceled or refunded'
      });
    }
  } catch (error) {
    console.error('❌ Error verifying tip:', error);
    res.status(500).json({ 
      error: 'Failed to verify tip',
      details: error.message 
    });
  }
});

// Google Play real-time webhook endpoint
app.post('/google-play-webhook', async (req, res) => {
  try {
    console.log('📥 Received webhook notification');
    
    const message = req.body.message;
    if (!message || !message.data) {
      console.log('⚠️ No message data');
      return res.status(200).send('OK');
    }

    const notificationData = JSON.parse(
      Buffer.from(message.data, 'base64').toString()
    );
    
    console.log('📦 Notification:', notificationData);

    // Handle subscription notifications
    if (notificationData.subscriptionNotification) {
      await handleSubscriptionNotification(notificationData.subscriptionNotification);
    }

    // Handle one-time product notifications (tips)
    if (notificationData.oneTimeProductNotification) {
      await handleOneTimeProductNotification(notificationData.oneTimeProductNotification);
    }

    res.status(200).send('OK');
  } catch (error) {
    console.error('❌ Error processing webhook:', error);
    res.status(500).send('Error');
  }
});

// Handle subscription notifications (blue tick)
async function handleSubscriptionNotification(notification) {
  const notificationType = notification.notificationType;
  const purchaseToken = notification.purchaseToken;
  const subscriptionId = notification.subscriptionId;

  console.log(`📱 Subscription Type: ${notificationType}, Token: ${purchaseToken}`);

  const auth = new google.auth.GoogleAuth({
    credentials: JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT),
    scopes: ['https://www.googleapis.com/auth/androidpublisher'],
  });

  const authClient = await auth.getClient();
  const androidPublisher = google.androidpublisher({
    version: 'v3',
    auth: authClient,
  });

  const purchase = await androidPublisher.purchases.subscriptions.get({
    packageName: process.env.PACKAGE_NAME || 'com.opanbaux.app',
    subscriptionId: subscriptionId,
    token: purchaseToken,
  });

  const purchaseData = purchase.data;
  const userId = purchaseData.obfuscatedExternalAccountId;
  const expiryTimeMillis = parseInt(purchaseData.expiryTimeMillis);
  const startTimeMillis = parseInt(purchaseData.startTimeMillis);

  console.log(`👤 User: ${userId}, Expiry: ${new Date(expiryTimeMillis)}`);

  switch (notificationType) {
    case 1: // SUBSCRIPTION_RECOVERED
    case 2: // SUBSCRIPTION_RENEWED  
    case 4: // SUBSCRIPTION_PURCHASED
      console.log('✅ Activating subscription...');
      
      await db.collection('users').doc(userId).update({
        isVerified: true,
        hasActiveSubscription: true,
        subscriptionExpiryDate: expiryTimeMillis,
        subscriptionStartDate: startTimeMillis,
        verificationType: 'premium',
        subscriptionId: purchaseToken,
        verificationDate: Date.now(),
        subscriptionStatus: 'active',
        pendingVerification: false,
      });

      await db.collection('purchase_logs').add({
        userId: userId,
        productId: subscriptionId,
        purchaseToken: purchaseToken,
        transactionDate: Date.now(),
        expiryDate: expiryTimeMillis,
        notificationType: notificationType,
        status: 'completed',
        platform: 'android',
      });

      console.log(`✅ Subscription activated for user: ${userId}`);
      break;

    case 3: // SUBSCRIPTION_CANCELED
      console.log('⚠️ Subscription canceled');
      
      await db.collection('users').doc(userId).update({
        subscriptionStatus: 'canceled',
        subscriptionCanceledDate: Date.now(),
      });
      break;

    case 13: // SUBSCRIPTION_EXPIRED
      console.log('❌ Subscription expired');
      
      await db.collection('users').doc(userId).update({
        isVerified: false,
        hasActiveSubscription: false,
        verificationType: 'free',
        subscriptionStatus: 'expired',
        subscriptionExpiredDate: Date.now(),
      });
      break;

    case 12: // SUBSCRIPTION_REVOKED
      console.log('🔄 Subscription revoked');
      
      await db.collection('users').doc(userId).update({
        isVerified: false,
        hasActiveSubscription: false,
        verificationType: 'free',
        subscriptionStatus: 'revoked',
        subscriptionRevokedDate: Date.now(),
      });
      break;
  }
}

// Handle one-time product notifications (tips)
async function handleOneTimeProductNotification(notification) {
  const notificationType = notification.notificationType;
  const purchaseToken = notification.purchaseToken;
  const sku = notification.sku;

  console.log(`💰 Tip Type: ${notificationType}, SKU: ${sku}`);

  // Type 1 = ONE_TIME_PRODUCT_PURCHASED
  // Type 2 = ONE_TIME_PRODUCT_CANCELED
  
  if (notificationType === 1) {
    console.log('✅ Tip purchase confirmed by Google Play');
    // Tip is already processed by /verify-tip endpoint
    // This is just a confirmation
  } else if (notificationType === 2) {
    console.log('⚠️ Tip purchase canceled/refunded');
    // Handle refund - reverse the tip transaction
    // Find and reverse the transaction
  }
}

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Opanbaux Server running on port ${PORT}`);
  console.log(`📍 Webhook URL: https://your-app.onrender.com/google-play-webhook`);
  console.log(`🔵 Blue Tick Verification: /verify-purchase`);
  console.log(`💰 Tip Verification: /verify-tip`);
});
