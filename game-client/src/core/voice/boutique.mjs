/** The mirror reuses the beauty action recordings for equivalent tasks. */
export function registerBoutique(r) {
  const zones = r.scope('boutique', 'zones');
  for (const [id, text] of Object.entries({
    house: 'Starry Fashion House', window: 'Window', clothes: 'Clothes', gowns: 'Gowns', fitting: 'Fitting',
    beauty: 'Beauty', stage: 'Stage', checkout: 'Checkout', separates: 'Separates', shoes: 'Shoes',
    accessories: 'Accessories', studio: 'Studio', audience: 'Audience',
  })) zones.say(id, text, { category: 'scene-title', tier: 1 });

  const objects = r.scope('boutique', 'objects');
  for (const [id, text] of Object.entries({
    door: 'Exit', bagstand: 'Ribbon Bag', window: 'Today’s look', tops: 'Tops & coats', bottoms: 'Bottoms',
    gown1: 'Party dresses', gown2: 'Day dresses', shoes: 'Shoes & socks', bench: 'Try on shoes', bags: 'Bags',
    accessories: 'Accessories', fitting: 'Fitting room', mat: 'Pet cushion', makeup: 'Makeup', stool: 'Makeup chair',
    fabric: 'Fabric', sew: 'Sewing', decorate: 'Trim', iron: 'Iron', photo: 'Portraits', camera: 'Camera',
    runway: 'Runway', audience: 'Seat', checkout: 'Checkout', stock: 'Stockroom', stockhooks: 'Stock hooks', cart: 'Clothing rail', chest: 'Stock box',
  })) objects.say(id, text, { category: 'item', tier: 1 });
  for (let i = 1; i <= 3; i++) objects.say('fitting' + i, 'Fitting room ' + i, { category: 'item', tier: 1 });
  for (let i = 1; i <= 8; i++) objects.say('audience' + i, 'Seat', { category: 'item', tier: 1 });

  const tools = r.scope('boutique', 'tools');
  for (const [id, text] of Object.entries({
    mirror: 'Makeup mirror', powder: 'Powder puff', blush: 'Blush brush', lips: 'Lip gloss',
    eyeshadow: 'Eyeshadow brush', stars: 'Star stickers', crown: 'hair clip', wipe: 'Cotton pad',
    fabric: 'Fabric', scissors: 'Sewing scissors', machine: 'Sewing machine', iron: 'Clothes iron',
    thread: 'Thread card', trim: 'Trim pack', paper: 'Wrapping paper',
  })) tools.say(id, text, { category: 'item', tier: 1 });

  const actions = r.scope('boutique', 'actions');
  for (const [id, a, b] of [
    ['powder', 'Pat both cheeks.', 'Tap each cheek with the puff.'],
    ['dip', 'Dip the brush in a color.', 'Pick a color for your brush.'],
    ['twist', 'Twist the cap open.', 'Turn the cap to open it.'],
    ['peel', 'Peel off a star.', 'Lift a star off the sheet.'],
    ['stars', 'Stick a star on your cheek.', "Let's add a star for the photo."],
    ['try', 'Can I try this on?', "Let's try this on."],
    ['turn', 'Turn around.', 'Show me the back.'],
    ['curtain', 'Pull the curtain closed.', "Let's close the curtain."],
    ['rack', 'Slide the hangers apart.', "Let's look through the rack."],
    ['shoe', 'Try on the shoes.', "Let's put on both shoes."],
    ['bag', 'Try on the bag.', "Let's try this bag."],
    ['checkout', 'Take this to the counter.', "Let's pay at the counter."],
    ['fabric', 'Choose your fabric.', 'Pick a fabric and a color.'],
    ['print', 'Roll the pattern onto the fabric.', 'Print a pattern on the fabric.'],
    ['cut', 'Cut along the line.', 'Follow the line with the scissors.'],
    ['sew', 'Press the pedal.', 'Sew the pieces together.'],
    ['trim', 'Add the decoration.', 'Place the decoration on the mark.'],
    ['edge', 'Finish the edge.', 'Follow the hem.'],
    ['iron', 'Iron the fabric.', 'Press the wrinkles out.'],
    ['fold', 'Fold the fabric.', 'Fold it in half.'],
    ['finish', 'Check the seams.', 'Look at both sides.'],
    ['pet', 'Press the snap.', 'Fasten the snap.'],
    ['pose', 'Choose a pose.', 'Strike a pose.'],
    ['photo', 'Smile for the camera!', "Let's take a photo."],
    ['exit', 'See you next time!', 'Come back and try another look!'],
  ]) {
    actions.say(id + '-1', a, { category: 'shop', tier: 1 });
    actions.say(id + '-2', b, { category: 'shop', tier: 1 });
  }
}
