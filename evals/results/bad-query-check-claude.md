# Bad-query set: free check, claude profile

24 of 24 cases pass: the prefetched search_history call (the app's own query for the message) leaves out every piece of the evidence, and the original question run through the same search brings all of it back. A run refuses to start until every case passes. Controls (the original questions) are listed for reference.

| Case | Kind | Prefetched query | Evidence left out of everything sent | Original question finds it |
| --- | --- | --- | --- | --- |
| play-para | paraphrased | Which drama did I go watch on that neighborhood stage? | yes | yes |
| play-wrong | wrong-entity | What musical did I catch at the opera house downtown? | yes | yes |
| play-vague | vague | what was the name of that show again? | yes | yes |
| bulb-para | paraphrased | What sort of light did I screw into the one next to my bed? | yes | yes |
| bulb-wrong | wrong-entity | What brand of globe did I fit in my reading light? | yes | yes |
| bulb-vague | vague | what was that lighting thing I have? | yes | yes |
| name-para | paraphrased | What was my surname before I got it switched? | yes | yes |
| name-wrong | wrong-entity | What was my maiden surname before I became a Winter? | yes | yes |
| name-vague | vague | remind me what I used to go by? | yes | yes |
| move-para | paraphrased | How much time did hauling all my stuff into the new place take? | yes | yes |
| move-wrong | wrong-entity | How long did the relocation to my new condo take? | yes | yes |
| move-vague | vague | how long did that whole thing take us? | yes | yes |
| mixer-para | paraphrased | Who was it that got me the kitchen appliance when I turned a year older? | yes | yes |
| mixer-wrong | wrong-entity | Who got me the blender as a present? | yes | yes |
| mixer-vague | vague | who got me that present again? | yes | yes |
| wedding-para | paraphrased | Where was the venue when my relative tied the knot? | yes | yes |
| wedding-wrong | wrong-entity | Where was my uncle's reception held? | yes | yes |
| wedding-vague | vague | where was that family do again? | yes | yes |
| bandung-para | paraphrased | That spot in the West Java city's mall with the good fried rice, what was it called? | yes | yes |
| bandung-wrong | wrong-entity | Remind me of the cafe at Chiampelas Wok you liked? | yes | yes |
| bandung-vague | vague | what was the place you said to eat at on my trip? | yes | yes |
| omelette-para | paraphrased | For that rolled Parisian breakfast dish, how many yolks go in? | yes | yes |
| omelette-wrong | wrong-entity | How many did you say for the Spanish tortilla recipe? | yes | yes |
| omelette-vague | vague | how many did you say I need for that one? | yes | yes |
| 58bf7951~original | original | What play did I attend at the local community theater? | no | yes |
| 8a137a7f~original | original | What type of bulb did I replace in my bedside lamp? | no | yes |
| c5e8278d~original | original | What was my last name before I changed it? | no | yes |
| caf9ead2~original | original | How long did it take to move to the new apartment? | no | yes |
| f4f1d8a4~original | original | Who gave me a new stand mixer as a birthday gift? | no | yes |
| d52b4f67~original | original | Where did I attend my cousin's wedding? | no | yes |
| c4f10528~original | original | I'm planning to visit Bandung again and I was wondering if you could remind me of the name of that restaurant in Cihampelas Walk that serves a great Nasi Goreng? | no | yes |
| e8a79c70~original | original | I was going through our previous conversation about making a classic French omelette, and I wanted to confirm - how many eggs did you say we need for the recipe? | no | yes |
